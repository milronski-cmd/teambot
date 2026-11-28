import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp } from './helpers.js';
import { now } from '../server/core/db.js';

// De zelfcheck (28 Nov 2026): once a week, without a model, what keeps the team from working on its own.

test('the self-check: all well says nothing; an app with an error, a paused routine and a bot without its AI are named', async () => {
  const t = await startTestApp({ mode: 'desktop' });
  try {
    const first = await t.api('POST', '/selfcheck/run', { notify: false });
    assert.deepEqual(first.items, [], 'a fresh install has nothing to report');

    const ctx = t.app.ctx;
    const owner = ctx.auth.owner()!;
    const ts = now();
    ctx.store.insert('mcp_connections', { id: 'mcp_x', user_id: owner.id, catalog_id: null, package: null, registry: null, name: 'Testapp', label: '', slug: 'testapp', transport: 'http', command: '', args: [], cwd: '', env: [], url: 'https://example.com/mcp', headers: [], auth: 'none', oauth: {}, trusted_at: null, allow_private: false, enabled: true, allow_actions: false, verified_at: ts, verify_result: null, status: 'error', last_error: 'HTTP 401 Unauthorized', server_info: null, idle_minutes: 10, timeout_sec: 60, created_at: ts, updated_at: ts });
    const bot = await t.api('POST', '/agents', { name: 'Kees', provider_id: t.providerId, model: 'mock-1', access_mode: 'auto' });
    ctx.store.exec("INSERT INTO routines (id, user_id, agent_id, name, status, paused_reason, created_at, updated_at) VALUES ('rtn_x', ?, ?, 'Mailcheck', 'paused', 'Automatisch gepauzeerd na 3 mislukte runs op rij', ?, ?)", owner.id, bot.id, ts, ts);
    ctx.store.exec("UPDATE agents SET provider_id = 'prv_weg' WHERE id = ?", bot.id);

    const r = await t.api('POST', '/selfcheck/run', { notify: false });
    const titles = r.items.map((i: any) => i.title);
    assert.ok(titles.some((x: string) => /App Testapp gaf een fout/.test(x)), titles.join(' | '));
    assert.ok(titles.some((x: string) => /Routine “Mailcheck” staat op pauze/.test(x)), titles.join(' | '));
    assert.ok(titles.some((x: string) => /Kees heeft geen AI meer/.test(x)), titles.join(' | '));
    // The last result is kept for the next look.
    const g = await t.api('GET', '/selfcheck');
    assert.equal(g.last.items.length, r.items.length);
  } finally {
    await t.close();
  }
});
