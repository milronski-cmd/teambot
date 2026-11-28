import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseAntigravityUsage } from '../server/modules/usage/parse.js';
import { sortWindows } from '../server/modules/usage/bar.js';

// Recorded from `agy -p "/usage" --output-format json` (agy 1.5.18, 28 nov 2026, Google AI Pro).
const RECORDED = {
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t98%\t2026-12-03T12:40:16Z\n',
  command: {
    name: 'usage',
    data: {
      description: 'Within each group, models share a weekly limit and a 5-hour limit.',
      groups: [
        {
          name: 'Gemini Models',
          description: 'Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 3.8 Flash',
          buckets: [
            { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.9811698198318481, reset_time: '2026-12-03T12:40:16Z' },
            { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.992745041847229, reset_time: '2026-11-28T12:44:47Z' },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0, reset_time: '2026-11-28T14:00:00Z' },
          ],
        },
      ],
    },
  },
};

test('Antigravity /usage: the Gemini and Claude/GPT quotas as windows; only Gemini can stop the engine', () => {
  const now = Date.parse('2026-11-28T12:40:00Z');
  const r = parseAntigravityUsage(RECORDED, now)!;
  assert.ok(r);
  assert.equal(r.source, 'usage-command');
  assert.equal(r.billing, 'subscription');
  const byId = Object.fromEntries(r.windows.map((w) => [w.id, w]));
  assert.deepEqual(Object.keys(byId).sort(), ['claude-gpt:10080', 'claude-gpt:300', 'gemini:10080', 'gemini:300']);
  assert.equal(byId['gemini:10080'].usedPercent, 1.9);
  assert.equal(byId['gemini:10080'].label, 'Gemini · week');
  assert.equal(byId['gemini:300'].label, 'Gemini · 5 uur');
  assert.equal(byId['gemini:300'].resetsAt, Date.parse('2026-11-28T12:44:47Z'));
  assert.equal(byId['claude-gpt:10080'].resetsAt, null, '1970 = never used, no reset');
  assert.equal(byId['claude-gpt:10080'].usedPercent, 0);
  // The Claude/GPT 5-hour quota is full: shown as reached, but it does not block the engine (the bots run on Gemini).
  assert.equal(byId['claude-gpt:300'].level, 'limit');
  assert.equal(byId['claude-gpt:300'].partial, true);
  assert.equal(r.blocked, undefined);
  // In the bar: Gemini first (5 hours, week), then Claude/GPT.
  assert.deepEqual(sortWindows(r.windows).map((w) => w.id), ['gemini:300', 'gemini:10080', 'claude-gpt:300', 'claude-gpt:10080']);
});

test('Antigravity /usage: a full Gemini quota blocks; nothing usable is null', () => {
  const full = JSON.parse(JSON.stringify(RECORDED));
  full.command.data.groups[0].buckets[1].remaining_fraction = 0;
  assert.equal(parseAntigravityUsage(full, Date.parse('2026-11-28T12:40:00Z'))!.blocked, true);
  assert.equal(parseAntigravityUsage({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }), null);
  assert.equal(parseAntigravityUsage(null), null);
  assert.equal(parseAntigravityUsage('geen json'), null);
});
