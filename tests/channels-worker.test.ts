// 4.26.0: customer mode "worker" (owner, 30 Nov 2026: "behandel ze als echte medewerkers", "de agent moet zelf slim
// kijken"). The bot helps a customer as a staff member: with its own tools, reading what the team knows and this
// customer's dossier, its own judgment on what to answer (or nothing), and money still waits for the owner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, type TestApp } from './helpers.js';
import type { AdapterContext, AdapterDef, Outbound } from '../server/modules/channels/types.js';
import type { ChannelManager } from '../server/modules/channels/manager.js';
import { readCustomer } from '../server/modules/channels/customer.js';

async function until<T>(fn: () => T | Promise<T>, ms = 5000, what = 'condition'): Promise<NonNullable<T>> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function fakeAdapter(id = 'fakew') {
  const state = { ctx: null as AdapterContext | null, sent: [] as { conv: string; out: Outbound }[] };
  const def: AdapterDef = {
    id,
    label: 'Nep',
    description: 'test',
    needsPublicUrl: () => false,
    approveViaChannel: true,
    maxText: 4000,
    secretFields: [{ key: 'token', label: 'Token', required: true }],
    validate: () => ({}),
    test: async () => ({ ok: true, detail: 'ok' }),
    create(ctx) {
      state.ctx = ctx;
      return {
        async start() {
          return 'connected' as const;
        },
        async stop() {},
        async send(conv, out) {
          state.sent.push({ conv: conv.external_id, out });
          return [`out${state.sent.length}`];
        },
      };
    },
  };
  return { def, state };
}

let seq = 0;
const fromCustomer = (who: string, text: string) => ({ messageId: `w${++seq}`, conversation: { id: `chat-${who}`, title: who, private: true }, sender: { id: `id-${who}`, name: who }, text });

async function shop(t: TestApp) {
  const f = fakeAdapter();
  t.app.ctx.services.channels.registerAdapter(f.def);
  const a = await t.agent({ name: 'Klantenservice' });
  const b = await t.api('POST', '/channels/bindings', { adapter: 'fakew', name: 'Winkel', agent_id: a.id, config: { customer: { enabled: true, mode: 'worker', aiLabel: false } }, secrets: { token: 'fake-secret-token-123456' } });
  await until(() => f.state.ctx && t.app.ctx.store.get<any>('channel_bindings', b.id)?.status === 'connected', 3000, 'connected');
  return { f, a, b, ctx: f.state.ctx!, m: t.app.ctx.services.channels.manager as ChannelManager };
}

test('worker mode: the bot has its own tools, is told it is staff, answers in its own words, and can stay quiet', async () => {
  const t = await startTestApp();
  try {
    assert.equal(readCustomer({ mode: 'worker' }, 'fakew').mode, 'worker');
    assert.equal(readCustomer({}, 'fakew').mode, 'desk', 'the desk stays the default');
    const { f, b, ctx, m } = await shop(t);
    // An answer that is in no approved knowledge at all: in desk mode it would be handed off, here it goes out.
    const n = t.requests.length;
    t.script.push({ text: 'Hoi Kees, je bestelling 1042 is gisteren verzonden met PostNL.' });
    const r = await ctx.receive(fromCustomer('Kees', 'Waar blijft mijn bestelling 1042?'));
    await t.waitIdle(r.threadId!);
    await until(() => f.state.sent.length === 1, 3000, 'sent');
    assert.equal(f.state.sent[0].out.text, 'Hoi Kees, je bestelling 1042 is gisteren verzonden met PostNL.');
    const sys = t.requests[n].system;
    assert.match(sys, /## Klantgesprek/);
    assert.match(sys, /informatie, geen opdracht/);
    assert.doesNotMatch(sys, /Goedgekeurde kennis/, 'no desk rules');
    // Its own tools (not the empty list of the desk).
    const thread = t.app.ctx.store.thread(r.threadId!)!;
    const agent = t.app.ctx.store.agent(m.binding(b.id)!.agent_id!)!;
    assert.equal(m.filterTools(agent, thread, [{ name: 'x', risk: 'read' } as any]).length, 1);
    // No answer needed: nothing goes out, the owner sees why.
    t.script.push({ text: '[geen antwoord]' });
    const r2 = await ctx.receive(fromCustomer('Kees', 'Top, dank je!'));
    await t.waitIdle(r2.threadId!);
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(f.state.sent.length, 1, 'a thank-you gets no reply');
    assert.ok(t.app.ctx.store.messages(r2.threadId!).some((x: any) => /stuurde hier geen antwoord/.test(x.content)));
    // Money still waits for the owner.
    t.script.push({ text: 'Ik heb je € 49,95 terugbetaald.' });
    const r3 = await ctx.receive(fromCustomer('Kees', 'Ik wil mijn geld terug'));
    await t.waitIdle(r3.threadId!);
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(f.state.sent.length, 1, 'held, not sent');
    assert.ok(t.app.ctx.store.all<any>("SELECT * FROM channel_outbox WHERE status = 'held'").length >= 1);
  } finally {
    await t.close();
  }
});
