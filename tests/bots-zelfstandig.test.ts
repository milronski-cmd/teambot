import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isContextOverflow, plainEngineError } from '../server/agent/fallback.js';
import { compactJson, httpProxyTool, proxyCallRisk } from '../server/modules/mcp/tools.js';
import { findAccounts } from '../server/modules/mcp/bank.js';
import { ownerFirst } from '../server/modules/skills/tools.js';
import { Broker, sendsMessage } from '../server/tools/broker.js';
import { usualAppTools } from '../server/tools/selection.js';
import { looksOffline, sampleTool } from '../server/modules/mcp/health.js';

// 28 Nov 2026: the checks of a real team (customer service routine, bank, skills, warnings) and what came of them.

const THRASH =
  'Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous compact, 3 times in a row. A file being read or a tool output is likely too large for the context window. Try reading in smaller chunks, or use /clear to start fresh.';

test('a conversation that outgrew the engine is recognised and told in plain Dutch, not in cut-off English', () => {
  assert.equal(isContextOverflow(THRASH), true);
  assert.equal(isContextOverflow('prompt is too long: 213000 tokens > 200000 maximum'), true);
  assert.equal(isContextOverflow('rate limit reached, try again in 5 minutes'), false);
  assert.equal(isContextOverflow('Overloaded'), false);
  const plain = plainEngineError(THRASH, { engine: 'Claude Code' });
  assert.match(plain, /^Claude Code liep vast: het werkgeheugen/);
  assert.match(plain, /frisse sessie/);
  assert.doesNotMatch(plain, /thrashing/);
});

test('an app answer in JSON loses indentation and empty fields, keeps every value (also 0 and false) and the order', () => {
  const item = (i: number) => ({ id: `du_${i}`, amount: 6000, evidence: { access_activity_log: null, billing_address: null, cancellation_policy: null, customer_communication: '' }, refunded: false, n: 0, list: [], tags: ['x'] });
  const big = JSON.stringify({ object: 'list', data: [item(1), item(2), item(3), { id: 'du_4', amount: 0, note: null }], has_more: false }, null, 2);
  assert.ok(big.length > 300);
  const out = compactJson(big);
  assert.ok(out.length < big.length / 2, `${out.length} < ${big.length / 2}`);
  const kept = (i: number) => ({ id: `du_${i}`, amount: 6000, refunded: false, n: 0, tags: ['x'] });
  assert.deepEqual(JSON.parse(out), { object: 'list', data: [kept(1), kept(2), kept(3), { id: 'du_4', amount: 0 }], has_more: false });
  // Not JSON, or too short to matter: exactly as it was.
  const text = 'HTTP 200\n' + 'regel '.repeat(100);
  assert.equal(compactJson(text), text);
  assert.equal(compactJson('{"a": null}'), '{"a": null}');
  assert.equal(compactJson('{ niet: json ' + 'x'.repeat(400)), '{ niet: json ' + 'x'.repeat(400));
});

test('Revolut: one IBAN for EUR and USD; the currency (or the id) picks the account, the question says so', () => {
  const links: any[] = [
    { bank: 'Revolut', validUntil: '2027-05-23', accounts: [{ uid: 'a-eur', iban: 'LT123456789', name: 'Zakelijk', currency: 'EUR' }, { uid: 'a-usd', iban: 'LT123456789', name: 'Zakelijk', currency: 'USD' }] },
    { bank: 'ING', validUntil: '2027-05-23', accounts: [{ uid: 'i-1', iban: 'NL00INGB0001236063', name: 'Rekening', currency: 'EUR' }] },
  ];
  assert.equal(findAccounts(links, 'LT123456789').length, 2);
  assert.deepEqual(findAccounts(links, 'LT123456789', 'usd').map((a) => a.uid), ['a-usd']);
  assert.deepEqual(findAccounts(links, 'LT123456789 USD').map((a) => a.uid), ['a-usd']);
  assert.deepEqual(findAccounts(links, 'a-eur').map((a) => a.uid), ['a-eur']);
  assert.deepEqual(findAccounts(links, '6063').map((a) => a.uid), ['i-1']);
  assert.throws(() => findAccounts(links, 'LT123456789', 'GBP'), /Geen gekoppelde rekening in GBP/);
});

test('a skill that reads or checks payments is active at once; one that pays, refunds, buys or raises a budget waits', () => {
  const waits = [
    'Verhoog het dagbudget van campagnes die goed lopen met 20%.',
    'Verhoog het budget als de ROAS niet daalt.',
    'Betaal de factuur van de leverancier.',
    'Maak een refund voor de klant van FA-1066.',
    'Terugbetalen aan de klant binnen 14 dagen.',
    'Koop backlinks bij een linkbuilder.',
  ];
  const active = [
    'Controleer de betaling en het betaalgeschil in Stripe.',
    'Bekijk de betaalstatus en amount_refunded.',
    'Lees de ad spend per campagne.',
    'Geen betaling doen zonder akkoord van de eigenaar.',
    // The owner's rule written in the skill itself: nothing goes out and nothing is paid back without his yes.
    'Niets versturen, indienen of terugbetalen zonder akkoord. Splits waar nodig: een deel terugbetalen, de rest betwisten.',
    'Bereid geschilbewijs voor. Indienen, terugbetalen en versturen gebeurt pas na akkoord van de eigenaar.',
    // "verzending" is the parcel, not a message.
    'Terugbetaling mag wachten tot de goederen binnen zijn of de klant verzending aantoont.',
    // 29 Nov 2026: checking skills that only forbid, advise or check (seven waited for the owner).
    'Plaats geen echte bestelling en doe geen terugbetalingen tijdens de controle.',
    'Niets terugbetalen, geen orderstatus wijzigen, niets naar klanten sturen.',
    'Toets of terugbetalen kan vóór de deadline.',
    'Controleer na een wijziging de productpagina en de checkout op de live site.',
    'Retarget people who didn’t buy last time.',
    'Zoek in de mail van de klant naar het ordernummer.',
    'Een overboeking van de klant staat nog niet op de rekening.',
  ];
  const sendsNot = [
    'Plaats geen echte bestelling en verstuur niets naar klanten tijdens de controle.',
    'Zoek aanvragen van leads die niet zijn doorgestuurd of beantwoord.',
    'Gebruik dit als klanten ons mailen over een ander bedrijf.',
    'Ga na of er klanten op antwoord wachten, ook klanten wier mail in spam staat.',
  ];
  for (const s of sendsNot) assert.equal(ownerFirst(s, 'ok'), null, s);
  // A negation in another clause does not cancel the send.
  assert.match(String(ownerFirst('Als de klant niet heeft betaald, stuur de klant een herinnering.', 'ok')), /stuurt zelf berichten/);
  assert.match(String(ownerFirst('Betaal de klant het bedrag terug.', 'ok')), /geeft geld uit/);
  for (const s of waits) assert.match(String(ownerFirst(s, 'ok')), /geeft geld uit/, s);
  for (const s of active) assert.equal(ownerFirst(s, 'ok'), null, s);
  assert.match(String(ownerFirst('Verstuur elke klant met een open offerte een e-mail.', 'ok')), /stuurt zelf berichten aan klanten/);
  assert.equal(ownerFirst('Zet een conceptantwoord aan de klant klaar; de eigenaar verstuurt het zelf.', 'ok'), null);
});

test('"Maar berichten aan mensen eerst vragen": mail and chat ask, the bot’s own outside work and its sites run, payments ask', () => {
  const broker = new Broker(() => ({ services: {} }) as any);
  const bot: any = { access_mode: 'full', tool_policy: {}, settings: { fullAccessExternal: true, askBeforeSending: true } };
  assert.equal(broker.decide(bot, { name: 'mcp_google_gmail_send', risk: 'danger' }), 'ask');
  assert.equal(broker.decide(bot, { name: 'mcp_outlook_outlook_send', risk: 'danger' }), 'ask');
  assert.equal(broker.decide(bot, { name: 'channel_send', risk: 'danger' }), 'ask');
  assert.equal(broker.decide(bot, { name: 'mcp_github_merge_pull_request', risk: 'danger' }), 'allow');
  assert.equal(broker.decide(bot, { name: 'mcp_google_gmail_trash', risk: 'danger' }), 'allow');
  assert.equal(broker.decide(bot, { name: 'mcp_google_gmail_draft', risk: 'write' }), 'allow');
  assert.equal(broker.decide(bot, { name: 'mcp_stripe_create_refund', risk: 'danger', impact: 'payment' }), 'ask');
  // Sending to the owner himself stays the bot's own work.
  assert.equal(broker.decide(bot, { name: 'channel_send', risk: 'danger', impact: 'local' }), 'allow');
  // Without the switch nothing changes.
  const before: any = { access_mode: 'full', tool_policy: {}, settings: { fullAccessExternal: true } };
  assert.equal(broker.decide(before, { name: 'mcp_google_gmail_send', risk: 'danger' }), 'allow');
  for (const n of ['mcp_google_gmail_send', 'channel_send', 'mcp_outlook_outlook_send', 'mcp_slack_post_message']) assert.equal(sendsMessage(n), true, n);
  for (const n of ['mcp_google_gmail_draft', 'mcp_forward_email_forwardemail_alias_delete', 'mcp_google_gmail_trash', 'mcp_github_merge_pull_request']) assert.equal(sendsMessage(n), false, n);
});

test('the app tools a bot used on two days or three times in the last two weeks are in its list from then on', () => {
  const now = Date.parse('2026-11-28T12:00:00Z');
  const rows = [
    { slug: 'google', tool: 'gmail_search', n: 5 },
    { slug: 'stripe_betalingen', tool: 'stripe_api_read', n: 3 },
  ];
  const seen: any[] = [];
  const store = { all: (sql: string, ...args: any[]) => (seen.push({ sql, args }), rows) } as any;
  assert.deepEqual(usualAppTools(store, 'ag_1', now), ['mcp_google_gmail_search', 'mcp_stripe_betalingen_stripe_api_read']);
  assert.equal(seen[0].args[0], 'ag_1');
  assert.equal(seen[0].args[1], '2026-11-14T12:00:00.000Z');
  assert.match(seen[0].sql, /COUNT\(DISTINCT substr\(l\.created_at, 1, 10\)\) >= 2 OR COUNT\(\*\) >= 3/);
  // No apps module: nothing extra, no error.
  assert.deepEqual(usualAppTools({ all: () => { throw new Error('no such table: mcp_calls'); } } as any, 'ag_1'), []);
});

test('an app check without internet is no "werkt niet meer"; a refused login is', () => {
  for (const e of ['getaddrinfo ENOTFOUND gmail.googleapis.com', 'fetch failed', 'connect ECONNREFUSED 1.2.3.4:443', 'Request timed out']) assert.equal(looksOffline(e), true, e);
  for (const e of ['invalid_grant: Token has been expired or revoked', 'HTTP 401 Unauthorized', 'De app gaf een fout terug.']) assert.equal(looksOffline(e), false, e);
});

test('the daily app check never calls a tool that needs input (a test of one GitHub file made it fail every day)', () => {
  const tool = (name: string, required: string[] = [], risk = 'read') => ({ name, present: 1, server_risk: risk, user_risk: null, input_schema: { type: 'object', properties: {}, required } });
  const rows = [tool('get_file_contents', ['owner', 'repo']), tool('search_code', ['query']), tool('get_me'), tool('create_branch', [], 'write')];
  const ctx = (list: any[]) => ({ store: { find: () => list } }) as any;
  const conn = (sample: string) => ({ id: 'mcp_1', verify_result: { sample: { tool: sample } } }) as any;
  assert.equal(sampleTool(ctx(rows), conn('get_file_contents'))?.name, 'get_me');
  assert.equal(sampleTool(ctx(rows), conn('get_me'))?.name, 'get_me');
  // Nothing tested yet, or the tested tool is gone: no check (as before).
  assert.equal(sampleTool(ctx(rows), { id: 'mcp_1', verify_result: null } as any), null);
  assert.equal(sampleTool(ctx(rows), conn('weg')), null);
  // Only tools that need input: none to call.
  assert.equal(sampleTool(ctx([tool('get_file_contents', ['owner'])]), conn('get_file_contents')), null);
});

test('one app tool for any API call ({method, path}): a DELETE through it is "danger"', () => {
  assert.equal(httpProxyTool({ type: 'object', properties: { method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }, path: { type: 'string' } } }), true);
  assert.equal(httpProxyTool({ type: 'object', properties: { method: { type: 'string', enum: ['GET', 'POST'] }, path: { type: 'string' } } }), false);
  assert.equal(httpProxyTool({ type: 'object', properties: { query: { type: 'string' } } }), false);
  // Putting a Tag Manager version live is a step outward too; reading and changing a workspace stay the tool's own risk.
  assert.equal(proxyCallRisk({ method: 'POST', path: 'accounts/1/containers/2/versions/4:publish' }, 'write'), 'danger');
  assert.equal(proxyCallRisk({ method: 'DELETE', path: '/products/abc' }, 'write'), 'danger');
  assert.equal(proxyCallRisk({ method: 'POST', path: 'accounts/1/containers/2/workspaces/3/tags' }, 'write'), 'write');
  assert.equal(proxyCallRisk({ method: 'GET', path: '/orders' }, 'write'), 'write');
});
