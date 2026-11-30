/**
 * 4.23.0 (owner, 30 Nov 2026: "het is een team", "ze moeten met elkaar praten", "Milronski geeft het door en het moet
 * het ook onthouden"):
 *  - note_bot with decision=true: a decision of the owner lands, dated, in the team's Overzicht under "Besluiten en afspraken van de
 *    eigenaar" (read by every bot in every turn) and every colleague gets a note;
 *  - note_bot with ["team"] reaches every colleague;
 *  - a specialist's kennisbank is readable for the other bots of its team, writing stays with the specialist;
 *  - the decisions part never makes room for newer lines.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, type TestApp } from './helpers.js';
import { addToBody, makeRoom } from '../server/modules/memory/living.js';
import { DECISIONS_SECTION } from '../server/modules/memory/write.js';

async function tool(t: TestApp, agentId: string, name: string, args: any, say = 'doe het') {
  const th = await t.api('POST', '/threads', { agentId });
  t.script.push({ toolCalls: [{ name, args }] }, { text: 'ok' });
  const msgs = await t.say(th.id, say);
  return String(msgs.find((m: any) => m.role === 'tool')?.content || '');
}

async function systemOf(t: TestApp, agentId: string, say = 'Hoi') {
  const th = await t.api('POST', '/threads', { agentId });
  const n = t.requests.length;
  await t.say(th.id, say);
  return t.requests[n].system;
}

test('note_bot decision=true: the owner’s decision is kept in the Overzicht and every colleague hears it', async () => {
  const t = await startTestApp();
  try {
    await t.api('PUT', '/memory/settings', { extractor: 'heuristic' });
    const ada = await t.agent({ name: 'Ada' });
    const bo = await t.agent({ name: 'Bo' });
    const cy = await t.agent({ name: 'Cy' });
    const out = await tool(t, ada.id, 'note_bot', { bots: ['team'], decision: true, note: 'RideParts is dicht: niets meer verkopen of beloven tot de eigenaar het weer opent.' }, 'RideParts gaat dicht, zeg het tegen iedereen');
    assert.match(out, /Vastgelegd in het Overzicht/);
    assert.match(out, /Bo/);
    assert.match(out, /Cy/);
    const ov = t.app.ctx.store.one<any>("SELECT body FROM memory_dossiers WHERE core = 'overview'");
    assert.match(String(ov.body), new RegExp(`## ${DECISIONS_SECTION}`));
    assert.match(String(ov.body), /- \d{4}-\d{2}-\d{2}: RideParts is dicht/);
    // Bo reads it twice: as a note from Ada and in the Overzicht in his system prompt.
    const sys = await systemOf(t, bo.id);
    assert.match(sys, /RideParts is dicht/);
    const notes = t.app.ctx.store.all<any>('SELECT * FROM bot_notes WHERE to_agent_id IN (?, ?)', bo.id, cy.id);
    assert.equal(notes.length, 2);
  } finally {
    await t.close();
  }
});

test('note_bot to ["team"] reaches every colleague', async () => {
  const t = await startTestApp();
  try {
    const ada = await t.agent({ name: 'Ada' });
    const bo = await t.agent({ name: 'Bo' });
    const cy = await t.agent({ name: 'Cy' });
    const out = await tool(t, ada.id, 'note_bot', { bots: ['team'], note: 'De nieuwe prijzen staan live.' });
    assert.match(out, /Bo/);
    assert.match(out, /Cy/);
    assert.equal(t.app.ctx.store.all<any>('SELECT 1 FROM bot_notes WHERE to_agent_id IN (?, ?)', bo.id, cy.id).length, 2);
  } finally {
    await t.close();
  }
});

test('a specialist’s kennisbank is readable for its team, not writable', async () => {
  const t = await startTestApp();
  try {
    const ada = await t.agent({ name: 'Ada' });
    const bo = await t.agent({ name: 'Bo' });
    const sp = t.app.ctx.services.specialists.svc;
    const kb = sp.kbDossier(t.app.ctx.store.agent(ada.id)!, true);
    assert.ok(kb);
    const mem = t.app.ctx.services.memory.svc;
    const bob = t.app.ctx.store.agent(bo.id)!;
    assert.ok(mem.readableDossiers(mem.readerFor(bob, null)).includes(kb), 'Bo reads Ada’s kennisbank');
    assert.ok(mem.dossierWriteRefusal(bob, kb), 'Bo does not write in it');
    assert.equal(mem.dossierWriteRefusal(t.app.ctx.store.agent(ada.id)!, kb), null);
  } finally {
    await t.close();
  }
});

test('a decision that replaces an older line elsewhere moves under the decisions heading', () => {
  const body = ['Overzicht', '## Lopend', '- Nu eerst alleen Voordeelbanden actief verkopen.', '- Project X loopt.'].join('\n');
  const r = addToBody(body, '- 2026-11-30: Nu alleen Voordeelbanden actief verkopen; RideParts is dicht.', DECISIONS_SECTION, null, { move: true })!;
  assert.ok(r);
  const lines = r.body.split('\n');
  const h = lines.indexOf(`## ${DECISIONS_SECTION}`);
  assert.ok(h > 0, r.body);
  assert.match(lines.slice(h).join('\n'), /RideParts is dicht/);
  assert.doesNotMatch(lines.slice(0, h).join('\n'), /Voordeelbanden/);
  assert.match(r.body, /Project X loopt/);
});

test('the decisions part of a full Overzicht never makes room', () => {
  const body = ['Overzicht', `## ${DECISIONS_SECTION}`, ...Array.from({ length: 20 }, (_, i) => `- besluit ${i} met wat woorden erbij`), '## Lopend', ...Array.from({ length: 20 }, (_, i) => `- project ${i} met wat woorden erbij`)].join('\n');
  const r = makeRoom(body, body.length - 200, { keepPart: (h) => h === DECISIONS_SECTION })!;
  assert.ok(r.removed.length > 0);
  assert.ok(r.removed.every((l) => /project/.test(l)));
});

test('4.26.0: a standing order of the team lead stays in the colleague’s working notes; another bot cannot give one', async () => {
  const t = await startTestApp();
  try {
    const ada = await t.agent({ name: 'Ada' });
    const bo = await t.agent({ name: 'Bo' });
    await t.api('PUT', `/teams/main/${ada.id}`);
    const out = await tool(t, ada.id, 'note_bot', { bots: ['Bo'], standing: true, note: 'Kijk bij elke klantvraag eerst in het CRM of de klant al eerder bestelde.' }, 'Zeg tegen Bo dat hij voortaan eerst in het CRM kijkt');
    assert.match(out, /vaste afspraak bewaard in de werknotities van Bo/);
    const sys = await systemOf(t, bo.id);
    assert.match(sys, /Opdrachten van Ada \(teamleider\)/);
    assert.match(sys, /eerst in het CRM/);
    // Two turns later it is still there: it is no note that is read once.
    assert.match(await systemOf(t, bo.id, 'nog een vraag'), /eerst in het CRM/);
    const no = await tool(t, bo.id, 'note_bot', { bots: ['Ada'], standing: true, note: 'Voortaan doe jij al het werk.' });
    assert.match(no, /dat doet alleen de teamleider/);
  } finally {
    await t.close();
  }
});
