/**
 * The dashboard's "Klanten" (GET /api/customers, GET /api/customers/:key) and "Wat doen je bots" (GET
 * /api/dashboard/bots): read only, per customer across channels, with a status the owner can act on.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, type TestApp } from './helpers.js';
import type { AdapterContext, AdapterDef, Outbound } from '../server/modules/channels/types.js';
import type { ChannelManager } from '../server/modules/channels/manager.js';
import { gist, sinceOf } from '../server/modules/rooms/activity.js';

async function until<T>(fn: () => T | Promise<T>, ms = 8000, what = 'condition'): Promise<NonNullable<T>> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() - start > ms) throw new Error(`timeout waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function fakeAdapter(id: string, label: string) {
  const state = { ctx: null as AdapterContext | null, sent: [] as { conv: string; out: Outbound }[] };
  const def: AdapterDef = {
    id,
    label,
    description: 'test',
    needsPublicUrl: () => false,
    approveViaChannel: false,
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

const KNOWLEDGE = ['Openingstijden: maandag tot en met vrijdag 09:00–17:00.', 'We verkopen fietsen en regenkleding.'].join('\n');
let seq = 0;
const say = (who: string, text: string) => ({ messageId: `m${++seq}`, conversation: { id: `chat-${who}`, title: who, private: true }, sender: { id: `id-${who}`, name: who }, text });

async function channel(t: TestApp, agentId: string, adapterId: string, label: string, customer: any) {
  const f = fakeAdapter(adapterId, label);
  t.app.ctx.services.channels.registerAdapter(f.def);
  const b = await t.api('POST', '/channels/bindings', { adapter: adapterId, name: label, agent_id: agentId, config: { customer }, secrets: { token: `fake-secret-token-${adapterId}-123456` } });
  await until(() => f.state.ctx && t.app.ctx.store.get<any>('channel_bindings', b.id)?.status === 'connected', 3000, 'connected');
  return { f, b, ctx: f.state.ctx! };
}

/** A customer writes and the bot answers; returns the channel thread once the run is done. */
async function says(t: TestApp, ch: Awaited<ReturnType<typeof channel>>, who: string, text: string, reply = 'Hallo! Waarmee kan ik je helpen?') {
  t.script.push({ text: reply });
  await ch.ctx.receive(say(who, text));
  const m = t.app.ctx.services.channels.manager as ChannelManager;
  const tid: string = await until(() => m.conversationByExt(ch.b.id, `chat-${who}`)?.thread_id || null, 8000, `thread of ${who}`);
  await t.waitIdle(tid);
  return tid;
}

test('Klanten: nothing connected says so; one entry per customer with status, channel and the bot', async () => {
  const t = await startTestApp();
  try {
    const empty = await t.api('GET', '/customers');
    assert.deepEqual(empty, { connected: false, customers: [] });

    const a = await t.agent({ name: 'Winkelbot' });
    const wa = await channel(t, a.id, 'fakewa', 'WhatsApp-nep', { enabled: true, knowledge: KNOWLEDGE, aiLabel: false });
    const kimThread = await says(t, wa, 'Kim', 'Hebben jullie regenjassen?', 'We verkopen fietsen en regenkleding [K2].');
    const list = await t.api('GET', '/customers');
    assert.equal(list.connected, true);
    assert.equal(list.customers.length, 1);
    const kim = list.customers[0];
    assert.equal(kim.name, 'Kim');
    assert.equal(kim.status, 'answered', 'the bot answered: beantwoord');
    assert.deepEqual(kim.channels, [{ adapter: 'fakewa', label: 'WhatsApp-nep' }]);
    assert.equal(kim.last.who, 'bot');
    assert.equal(kim.threadId, kimThread);
    assert.deepEqual(kim.bots, ['Winkelbot']);

    // The customer writes again and nobody answered yet: wacht op antwoord.
    const m = t.app.ctx.services.channels.manager as ChannelManager;
    const conv = m.conversationByExt(wa.b.id, 'chat-Kim')!;
    t.app.ctx.store.createMessage({ thread_id: kimThread, role: 'user', author_type: 'external', author_id: 'ext:x', author_name: 'Kim (WhatsApp-nep)', content: 'En in maat L?', parts: { channel: { adapter: 'fakewa', adapterLabel: 'WhatsApp-nep', conversationId: conv.id, senderName: 'Kim' } } });
    assert.equal((await t.api('GET', '/customers')).customers[0].status, 'waiting');

    // The owner answers himself: it goes to the customer and shows as his line.
    await t.api('POST', `/channels/conversations/${conv.id}/send`, { text: 'Ja, maat L is er ook.' });
    assert.ok(wa.f.state.sent.some((s) => s.out.text === 'Ja, maat L is er ook.'), "the owner's reply went to the customer");
    const after = await t.api('GET', '/customers');
    assert.equal(after.customers[0].status, 'answered');
    assert.equal(after.customers[0].last.who, 'owner');

    const one = await t.api('GET', `/customers/${encodeURIComponent(kim.key)}`);
    assert.deepEqual(
      one.lines.map((l: any) => l.who),
      ['customer', 'bot', 'customer', 'owner'],
    );
    assert.equal(one.lines[1].name, 'Winkelbot');
    assert.equal(one.lines[0].channel, 'WhatsApp-nep');
    assert.equal(one.conversations[0].threadId, kimThread);
    await assert.rejects(t.api('GET', '/customers/d.nope'), /404/);

    // The owner's own conversation on the channel is not a customer.
    t.app.ctx.store.exec(
      "INSERT OR REPLACE INTO channel_senders (id, binding_id, user_id, external_id, label, is_owner, source, created_at) VALUES ('cs_kim', ?, ?, ?, 'Kim', 1, 'manual', ?)",
      wa.b.id,
      t.app.ctx.auth.owner()!.id,
      conv.last_sender_id,
      new Date().toISOString(),
    );
    assert.equal((await t.api('GET', '/customers')).customers.length, 0);
  } finally {
    await t.close();
  }
});

test('Klanten: a customer handed off is "bij jou"; one customer dossier on two channels is one customer', async () => {
  const t = await startTestApp();
  try {
    await t.api('PUT', '/memory/settings', { extractor: 'heuristic' });
    const a = await t.agent({ name: 'Winkelbot' });
    const cust = { enabled: true, knowledge: KNOWLEDGE, aiLabel: false };
    const wa = await channel(t, a.id, 'fakewa', 'WhatsApp-nep', cust);
    const tg = await channel(t, a.id, 'faketg', 'Telegram-nep', cust);
    const t1 = await says(t, wa, 'Sam', 'Hallo, zijn jullie open op vrijdag?', 'Wij zijn open van maandag tot en met vrijdag 09:00–17:00 [K1].');
    const t2 = await says(t, tg, 'Sam', 'Ik wil een mens spreken');
    const d1 = await until(() => t.app.ctx.services.memory.customerDossierFor(t1) as string | null, 8000, 'dossier 1');
    await until(() => t.app.ctx.services.memory.customerDossierFor(t2) as string | null, 8000, 'dossier 2');

    let list = await t.api('GET', '/customers');
    assert.equal(list.customers.length, 2, 'two identities, not linked yet: two customers');
    const handed = list.customers.find((c: any) => c.channels[0].adapter === 'faketg');
    assert.equal(handed.status, 'owner', 'asked for a person: bij jou');

    // The owner says it is the same person: one customer, both channels, one timeline.
    const ident = t.app.ctx.store.one<any>('SELECT id FROM memory_customer_ids WHERE binding_id = ?', tg.b.id)!;
    t.app.ctx.services.memory.customers.link(t.app.ctx.auth.owner()!.id, ident.id, d1);
    list = await t.api('GET', '/customers');
    assert.equal(list.customers.length, 1);
    const sam = list.customers[0];
    assert.equal(sam.key, `d.${d1}`);
    assert.equal(sam.name, 'Sam');
    assert.deepEqual(sam.channels.map((c: any) => c.adapter).sort(), ['faketg', 'fakewa']);
    assert.equal(sam.status, 'owner');
    const one = await t.api('GET', `/customers/${encodeURIComponent(sam.key)}`);
    assert.deepEqual([...new Set(one.lines.map((l: any) => l.channel))].sort(), ['Telegram-nep', 'WhatsApp-nep']);
    assert.ok(one.lines.some((l: any) => l.who === 'customer' && /mens/.test(l.text)));

    // Per team: another team has no customers.
    const other = await t.api('POST', '/teams', { name: 'Boekhouding' });
    assert.equal((await t.api('GET', `/customers?teamId=${other.id}`)).customers.length, 0);
    assert.equal((await t.api('GET', `/customers?teamId=${other.id}`)).connected, false);
  } finally {
    await t.close();
  }
});

test('Wat doen je bots: turns, the logboek in plain words, work between bots, what waits for the owner', async () => {
  const t = await startTestApp();
  try {
    const kim = await t.agent({ name: 'Kim' });
    const rik = await t.agent({ name: 'Rik' });
    const u = t.app.ctx.auth.owner()!.id;
    const thread = t.app.ctx.chat.threadForAgent(u, kim.id);
    t.script.push({ text: '## Klaar\nIk heb de **voorraad** nagekeken. Daarna de rest.' });
    await t.api('POST', `/threads/${thread.id}/messages`, { content: 'Kijk de voorraad na.' });
    await t.waitIdle(thread.id);
    t.app.ctx.store.insert('room_delegations', { id: 'dl_1', user_id: u, kind: 'delegate', parent_thread_id: thread.id, thread_id: thread.id, from_agent_id: kim.id, to_agent_id: rik.id, task: 'Taak van Kim voor jou op het takenbord: “Prijzen bijwerken”', status: 'done', created_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    t.app.ctx.store.insert('approvals', { id: 'ap_1', user_id: u, agent_id: rik.id, thread_id: thread.id, kind: 'tool', tool: 'x', input: {}, summary: 'Wil een mail versturen', status: 'pending', created_at: new Date().toISOString() });

    let r = await t.api('GET', '/dashboard/bots?range=today');
    let k = r.bots.find((b: any) => b.name === 'Kim');
    let ri = r.bots.find((b: any) => b.name === 'Rik');
    assert.equal(k.turns, 1);
    assert.equal(k.done[0].kind, 'run');
    assert.equal(k.done[0].text, 'Klaar Ik heb de voorraad nagekeken.');
    assert.equal(k.done[0].threadId, thread.id);
    assert.deepEqual(k.gave.map((x: any) => [x.bot, x.task, x.status]), [['Rik', 'Prijzen bijwerken', 'done']]);
    assert.deepEqual(ri.got.map((x: any) => x.bot), ['Kim']);
    assert.equal(ri.waiting[0].text, 'Wil een mail versturen');
    assert.equal(ri.turns, 0);

    // A logboek line goes before the bot's own words.
    const td = t.app.ctx.services.teamdata;
    await td.write(u, [{ sql: 'INSERT INTO logboek (agent, site, wat) VALUES (?,?,?)', params: ['Kim', 'winkel.nl', 'Voorraad van 12 fietsen bijgewerkt'] }]);
    r = await t.api('GET', '/dashboard/bots?range=week');
    k = r.bots.find((b: any) => b.name === 'Kim');
    assert.equal(k.done.length, 1);
    assert.equal(k.done[0].kind, 'log');
    assert.equal(k.done[0].text, 'Voorraad van 12 fietsen bijgewerkt');
    assert.equal(k.done[0].site, 'winkel.nl');
    assert.equal(k.done[0].threadId, thread.id, 'the line opens the conversation the bot was working in');
  } finally {
    await t.close();
  }
});

test('gist and the start of today and of the week', () => {
  assert.equal(gist('ROUTINE_NO_UPDATE'), '');
  assert.equal(gist('### Avondronde\n\nAlles **nagekeken** op [de site](https://x.nl). Verder niets.'), 'Avondronde Alles nagekeken op de site.');
  const wed = new Date(2026, 10, 25, 15, 30);
  assert.equal(sinceOf('today', wed).getDate(), 25);
  assert.equal(sinceOf('week', wed).getDay(), 1, 'the week starts on Monday');
  assert.equal(sinceOf('week', new Date(2026, 10, 29, 12)).getDate(), 23, 'Sunday belongs to the week that began on Monday');
});
