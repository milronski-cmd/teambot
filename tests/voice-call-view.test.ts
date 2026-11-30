import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { DuplexSession, cleanView, type Brain } from '../server/modules/voice/duplex/session.js';
import { energyVad } from '../server/modules/voice/duplex/vad.js';
import { silenceOnlyTurn } from '../server/modules/voice/duplex/turn.js';

/**
 * 30 Nov 2026, the owner: "met Milronski bellen en blijven doorbellen als ik naar een andere agent of Wacht op jou ga,
 * zodat ik live dingen aan hem kan doorgeven terwijl ik een ander tabblad bekijk". The page tells the call which page is
 * open; the bot hears it with every sentence of the owner (turn context), and only in a live call.
 */

test('the page reports what it shows: the session hands it to the brain, cleaned to one short line', () => {
  const views: string[] = [];
  const brain: Brain = { async reply() {}, view: (v) => views.push(v) };
  const s = new DuplexSession({
    vad: energyVad({ minSilence: 0.2, minSpeech: 0.1, threshold: 0.5, level: 0.01 }),
    turn: silenceOnlyTurn,
    stt: async () => '',
    voice: { synth: async () => ({ pcm: Buffer.alloc(0), sampleRate: 22050 }) },
    brain,
    send: () => {},
    sendAudio: () => {},
    onEnd: () => {},
  });
  s.control({ type: 'view', text: 'Wacht op jou\n\u0007(wat op zijn beslissing wacht)' });
  s.control({ type: 'view', text: 'x'.repeat(500) });
  s.control({ type: 'view', text: '' });
  assert.deepEqual(views, ['Wacht op jou (wat op zijn beslissing wacht)', 'x'.repeat(160), '']);
  assert.equal(cleanView(undefined), '');
});

test('a spoken sentence in a live call says which page the owner looks at; a typed message never does', async () => {
  const t = await startTestApp();
  try {
    const bot = await t.agent({ name: 'Milronski', tool_groups: [] });
    const thread = await t.api('POST', '/threads', { agentId: bot.id });
    const ctxOf = async (input: any) => {
      const out: string[] = [];
      for (const h of t.app.ctx.hooks.turnContext) {
        const r = await h({ agent: t.app.ctx.store.agent(bot.id)!, thread, userId: bot.user_id, input });
        if (r) out.push(r);
      }
      return out.join('\n');
    };
    const live = await ctxOf({ role: 'user', content: 'Zet deze op de lijst', parts: { voice: { via: 'call', callId: 'vc_1', duplex: true, view: 'het gesprek met ADS' } } });
    assert.match(live, /kijkt de eigenaar in TeamBot naar: het gesprek met ADS\./);
    const ownChat = await ctxOf({ role: 'user', content: 'Hoe gaat het?', parts: { voice: { via: 'call', callId: 'vc_1', duplex: true } } });
    assert.doesNotMatch(ownChat, /kijkt de eigenaar/);
    const typed = await ctxOf({ role: 'user', content: 'Zet deze op de lijst', parts: { view: 'het gesprek met ADS' } });
    assert.doesNotMatch(typed, /kijkt de eigenaar/);
  } finally {
    await t.close();
  }
});
