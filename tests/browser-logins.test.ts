process.env.TEAMBOT_BROWSER_HEADLESS_ONLY = '1'; // never open GUI windows in tests

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { startTestApp, type TestApp } from './helpers.js';
import { cookieKey, mergeCaptured, planCookieSync, planStorageSync, valueHash, type LoginCookie } from '../server/modules/browser/logins.js';
import { browserCandidates, realProbes } from '../server/modules/browser/capabilities.js';
import { refusal } from '../server/modules/teams/manage.js';
import type { ComputerService } from '../server/modules/browser/service.js';

/**
 * "Mijn logins voor al je bots": the owner signs in once in his own login profile; every bot of his with its own
 * browser gets those cookies in its own profile (all at the same time, no lease), a member's bot never does, and no
 * cookie value is ever on disk in plain text.
 */

const SECRET = 'GEHEIM-sessie-waarde-8x7Kq2';
const ck = (name: string, value: string, domain = '.google.com', extra: Partial<LoginCookie> = {}): LoginCookie => ({ name, value, domain, path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax', ...extra });
const svcOf = (t: TestApp): ComputerService => t.app.ctx.services.computers._service;

/** A stand-in for a bot browser: just its cookie jar (what the sync uses). */
function fakeBrowser(initial: LoginCookie[]) {
  let jar = new Map(initial.map((c) => [cookieKey(c), c]));
  const calls: LoginCookie[][] = [];
  return {
    calls,
    jar: () => [...jar.values()],
    context: {
      cookies: async () => [...jar.values()],
      addCookies: async (list: LoginCookie[]) => {
        calls.push(list);
        for (const c of list) {
          if (c.expires !== -1 && c.expires < Date.now() / 1000) jar.delete(cookieKey(c));
          else jar.set(cookieKey(c), c);
        }
      },
    } as any,
  };
}

async function asUser(t: TestApp, token: string, method: string, p: string, body?: any) {
  const res = await fetch(t.app.url + '/api' + p, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as any };
}

/** Pretend a browser is installed (no browser is started by these tests). */
async function withBrowserCaps(svc: ComputerService) {
  const c = structuredClone(await svc.caps());
  c.caps.browser = { ...c.caps.browser, status: 'available' };
  svc.setCapabilities(c);
}

// ---------------- merge (pure) ----------------

test('merge: a login cookie wins for the same name/domain/path, the bot keeps its other cookies', () => {
  const login = [ck('SID', SECRET), ck('cart', 'login-cart', '.shop.nl')];
  const bot = [ck('SID', 'old-bot-value'), ck('own', 'bot-own', '.example.org'), ck('SID', 'other-path', '.google.com', { path: '/mail' })];
  const plan = planCookieSync(login, bot, {});
  assert.deepEqual(plan.add.map((c) => [c.name, c.domain, c.value]), [['SID', '.google.com', SECRET], ['cart', '.shop.nl', 'login-cart']]);
  assert.deepEqual(plan.remove, [], 'the bot’s own cookies (and the same name on another path) stay');
  assert.equal(plan.applied[cookieKey(login[0])], valueHash(SECRET));
  assert.ok(!JSON.stringify(plan.applied).includes(SECRET), 'what is remembered is a hash, never the value');
});

test('merge: an unchanged login cookie does not overwrite a value the site renewed in the bot; a changed one does', () => {
  const login = [ck('SID', 'v1', '.google.com', { expires: 2_000_000_000 })];
  const first = planCookieSync(login, [], {});
  assert.equal(first.add.length, 1);
  // the site renewed it in the bot
  const renewed = [ck('SID', 'v1-renewed', '.google.com', { expires: 2_000_000_000 })];
  assert.equal(planCookieSync(login, renewed, first.applied).add.length, 0);
  // the owner signed in again in the login profile: the new value wins
  const again = planCookieSync([ck('SID', 'v2', '.google.com', { expires: 2_000_000_000 })], renewed, first.applied);
  assert.deepEqual(again.add.map((c) => c.value), ['v2']);
  // the bot was logged out of that site (lasting cookie gone): not forced back while the login is unchanged
  assert.equal(planCookieSync(login, [], first.applied).add.length, 0);
  // a session cookie is gone after a restart of the bot's browser: it comes back
  const sess = [ck('S', 'x')];
  const s1 = planCookieSync(sess, [], {});
  assert.equal(planCookieSync(sess, [], s1.applied).add.length, 1);
});

test('merge: cookies that came from the login profile and are gone there are removed; expired ones are not copied', () => {
  const applied = planCookieSync([ck('SID', 'a'), ck('HSID', 'b')], [], {}).applied;
  const bot = [ck('SID', 'a'), ck('HSID', 'b'), ck('mine', 'c', '.example.org')];
  const plan = planCookieSync([ck('SID', 'a')], bot, applied);
  assert.deepEqual(plan.remove.map((c) => c.name), ['HSID'], 'only what came from the login profile, never the bot’s own');
  assert.equal(planCookieSync([ck('old', 'x', '.a.nl', { expires: 1000 })], [], {}).add.length, 0);
  // "Alles wissen" / the bot may no longer have them: everything that came from there goes, nothing else
  assert.deepEqual(planCookieSync([], bot, applied).remove.map((c) => c.name).sort(), ['HSID', 'SID']);
});

test('merge: local storage only when new or changed; a capture keeps origins of sites still signed in', () => {
  const sp = planStorageSync([{ origin: 'https://app.shop.nl', localStorage: [{ name: 'token', value: 't1' }] }], {});
  assert.deepEqual(sp.pending, [{ origin: 'https://app.shop.nl', items: [['token', 't1']] }]);
  assert.deepEqual(planStorageSync([{ origin: 'https://app.shop.nl', localStorage: [{ name: 'token', value: 't1' }] }], sp.applied).pending, []);
  const prev = { cookies: [ck('a', '1', '.shop.nl')], origins: [{ origin: 'https://app.shop.nl', localStorage: [{ name: 'k', value: 'v' }] }, { origin: 'https://weg.nl', localStorage: [{ name: 'k', value: 'v' }] }] };
  const next = mergeCaptured(prev, [ck('a', '1', '.shop.nl')], []);
  assert.deepEqual(next.origins.map((o) => o.origin), ['https://app.shop.nl'], 'a site without cookies (logged out) loses its storage');
});

// ---------------- service: owner only, encrypted at rest ----------------

test('Mijn logins: the owner’s bots get them, a member’s bot never; state encrypted at rest; never in API, audit or export', async () => {
  const t = await startTestApp();
  try {
    const svc = svcOf(t);
    await withBrowserCaps(svc);
    const store = t.app.ctx.store;
    const a = await t.agent({ tool_groups: ['files'] });
    const saved = await t.api('PUT', `/computers/${a.id}/config`, { mode: 'browser' });
    assert.equal(saved.config.use_logins, true, 'on by default');
    const agent = store.agent(a.id)!;
    assert.equal(svc.logins.enabledFor(agent), true);

    // what the owner signed in with (as a capture stores it)
    svc.logins.save(agent.user_id, { cookies: [ck('SID', SECRET), ck('cart', 'login-cart', '.shop.nl')], origins: [{ origin: 'https://app.shop.nl', localStorage: [{ name: 'token', value: SECRET + '-ls' }] }] });
    const profile = svc.profileFor(agent);
    const b = fakeBrowser([ck('SID', 'old'), ck('own', 'bot-own', '.example.org')]);
    await svc.logins.syncInto(agent, profile, b as any);
    const jar = Object.fromEntries(b.jar().map((c) => [`${c.name}@${c.domain}`, c.value]));
    assert.equal(jar['SID@.google.com'], SECRET, 'login cookie wins');
    assert.equal(jar['own@.example.org'], 'bot-own', 'the bot’s own cookie stays');
    assert.equal(jar['cart@.shop.nl'], 'login-cart');
    // a second sync without a change does nothing
    const n = b.calls.length;
    await svc.logins.syncInto(agent, profile, b as any);
    assert.equal(b.calls.length, n);

    // the card: sites only
    const view = await t.api('GET', '/computers/logins');
    assert.equal(view.allowed, true);
    assert.deepEqual(view.sites.map((s: any) => s.site), ['google.com', 'shop.nl']);
    assert.equal(view.bots, 1);

    // "Gebruik mijn logins" off: what came from there goes, the bot's own cookie stays
    await t.api('PUT', `/computers/${a.id}/config`, { use_logins: false });
    assert.equal(svc.logins.enabledFor(store.agent(a.id)!), false);
    await svc.logins.syncInto(store.agent(a.id)!, profile, b as any);
    assert.deepEqual(b.jar().map((c) => c.name), ['own'], 'what came from the owner is gone, the bot’s own cookie stays');
    await t.api('PUT', `/computers/${a.id}/config`, { use_logins: true });
    await svc.logins.syncInto(store.agent(a.id)!, profile, b as any);
    assert.ok(b.jar().some((c) => c.value === SECRET), 'back on: the owner’s logins are back');

    // a member of a shared server: no login profile, no logins for his bots, may not switch it on
    const m = t.app.ctx.auth.createUser({ name: 'Lid', email: `lid${Date.now()}@example.com`, password: 'wachtwoord123' });
    assert.notEqual(m.role, 'owner');
    const mt = t.app.ctx.auth.createSession(m.id).token;
    const mine = store.createAgent(m.id, { name: 'Bot van het lid', tool_groups: ['files', 'browser'] } as any);
    assert.equal(svc.logins.enabledFor(mine), false);
    const mb = fakeBrowser([]);
    await svc.logins.syncInto(mine, svc.profileFor(mine), mb as any);
    assert.equal(mb.jar().length, 0, 'a member’s bot never gets the owner’s logins');
    assert.equal((await asUser(t, mt, 'PUT', `/computers/${mine.id}/config`, { use_logins: true })).status, 403);
    const mv = await asUser(t, mt, 'GET', '/computers/logins');
    assert.equal(mv.body.allowed, false);
    assert.deepEqual(mv.body.sites, []);
    assert.equal((await asUser(t, mt, 'POST', '/computers/logins/open', { url: 'https://google.com' })).status, 403);
    assert.equal((await asUser(t, mt, 'POST', '/computers/logins/wipe', {})).status, 403);
    // a run of the owner's bot for a team member (shared bot) does not get them either
    assert.equal(svc.logins.enabledFor({ ...store.agent(a.id)!, settings: { sharedRun: { ownerId: a.user_id, memberId: m.id } } } as any), false);
    // a bot can never reach the login profile through the TeamBot API
    assert.ok(refusal('GET', '/computers/logins'));
    assert.ok(refusal('POST', '/computers/logins/open', {}));

    // encrypted at rest: no cookie or storage value anywhere in the database files
    store.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    for (const f of fs.readdirSync(t.dir).filter((x) => x.startsWith('teambot.db'))) {
      const raw = fs.readFileSync(path.join(t.dir, f)).toString('latin1');
      assert.ok(!raw.includes(SECRET), `no plain cookie value in ${f}`);
    }
    const row = store.one<any>('SELECT * FROM browser_login_state');
    assert.match(row.state_enc, /^v1:/);
    // never in an answer, the audit log, an event or the export
    assert.ok(!JSON.stringify(await t.api('GET', `/computers/${a.id}`)).includes(SECRET));
    assert.ok(!JSON.stringify(store.all('SELECT * FROM audit')).includes(SECRET));
    assert.ok(!JSON.stringify(svc.exportUser(agent.user_id)).includes(SECRET));
    assert.ok(!JSON.stringify(store.all('SELECT * FROM browser_login_sync')).includes(SECRET));

    // "Alles wissen": gone, and the bots lose what came from there at their next sync
    await t.api('POST', '/computers/logins/wipe', {});
    assert.equal(store.one('SELECT 1 AS x FROM browser_login_state'), undefined);
    const b2 = fakeBrowser([ck('SID', SECRET), ck('own', 'bot-own', '.example.org')]);
    await svc.logins.syncInto(store.agent(a.id)!, profile, b2 as any);
    assert.deepEqual(b2.jar().map((c) => c.name), ['own']);
  } finally {
    svcOf(t).setCapabilities(null);
    await t.close();
  }
});

// ---------------- real browser: one sign-in, two bots at the same time ----------------

const installed = browserCandidates(realProbes);

test('real browser: a cookie of the login profile is in two bot browsers running at the same time', { skip: installed.length ? false : 'Geen Edge/Chrome/Chromium gevonden op dit apparaat' }, async () => {
  const seen: { path: string; cookie: string }[] = [];
  const srv = http.createServer((req, res) => {
    seen.push({ path: req.url || '', cookie: String(req.headers.cookie || '') });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Winkel</title><h1>Hallo</h1>');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as any).port;
  const t = await startTestApp();
  try {
    const svc = svcOf(t);
    const store = t.app.ctx.store;
    const owner = store.users().find((u) => u.role === 'owner')!;
    // the owner's login profile (invisible here: headless-only in tests) with a sign-in cookie of the site
    await svc.logins.open(owner, { visible: false });
    const ls = svc.logins.session(owner.id)!;
    assert.ok(ls && !ls.headed);
    await ls.context.addCookies([{ name: 'login', value: SECRET, domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }]);
    assert.equal(await svc.logins.capture(owner.id), true);
    await svc.logins.done(owner);
    assert.equal(svc.logins.session(owner.id), null);
    // plus local storage of that site (as a capture of an open page stores it)
    const st = svc.logins.state(owner.id)!;
    assert.ok(st.cookies.some((c) => c.value === SECRET));
    svc.logins.save(owner.id, { ...st, origins: [{ origin: `http://127.0.0.1:${port}`, localStorage: [{ name: 'tb', value: 'ls-' + SECRET }] }] });

    const bots = [];
    for (const name of ['Een', 'Twee']) {
      const a = await t.agent({ name, tool_groups: ['files'] });
      await t.api('PUT', `/computers/${a.id}/config`, { mode: 'browser', allow_private: true });
      bots.push(a);
    }
    const tool = t.app.ctx.tools.get('browser_open')!;
    const ctxOf = (id: string) => {
      const agent = store.agent(id)!;
      const thread = store.createThread({ user_id: agent.user_id, agent_id: agent.id });
      const run = store.createRun({ thread_id: thread.id, agent_id: agent.id, user_id: agent.user_id, status: 'running' });
      return { ctx: t.app.ctx, agent, thread, run, userId: agent.user_id, signal: new AbortController().signal, toolCallId: 'c', progress: () => {} } as any;
    };
    // both at the same time, each in its own profile
    const out = await Promise.all(bots.map((a, i) => tool.run({ url: `http://127.0.0.1:${port}/bot${i}` }, ctxOf(a.id))));
    for (const r of out) assert.doesNotMatch(typeof r === 'string' ? r : r.text, /mislukt|Geblokkeerd/i);
    const p0 = svc.profileFor(store.agent(bots[0].id)!);
    const p1 = svc.profileFor(store.agent(bots[1].id)!);
    assert.notEqual(p0.id, p1.id, 'each bot keeps its own profile');
    assert.ok(svc.browsers.get('p:' + p0.id) && svc.browsers.get('p:' + p1.id), 'both browsers run at the same time');
    for (const i of [0, 1]) assert.ok(seen.find((x) => x.path === `/bot${i}`)?.cookie.includes(`login=${SECRET}`), `bot ${i} is signed in with the owner's cookie`);
    for (const p of [p0, p1]) assert.equal(await svc.browsers.get('p:' + p.id)!.active.evaluate(() => localStorage.getItem('tb')), 'ls-' + SECRET, 'local storage too');
    assert.ok(!seen.some((x) => x.path === '/' && !x.cookie), 'putting local storage in place contacted nothing');
    for (const p of [p0, p1]) assert.equal(svc.browsers.get('p:' + p.id)!.pages().length, 1, 'no extra tab left behind');
    // nothing of it in plain text in the database
    store.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    for (const f of fs.readdirSync(t.dir).filter((x) => x.startsWith('teambot.db'))) assert.ok(!fs.readFileSync(path.join(t.dir, f)).toString('latin1').includes(SECRET));
    for (const a of bots) svc.leases.releaseHolder(a.id);
  } finally {
    await t.close();
    srv.close();
  }
});
