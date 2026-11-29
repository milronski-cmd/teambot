import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Zod `.regex()` patterns end up as `pattern` in the tools' JSON schemas. Go-based agents (Antigravity) check
 * those against the 2020-12 metaschema with RE2, so a lookahead, lookbehind or backreference makes the WHOLE
 * toolbox fail ("advertises an invalid parameter schema") and the bot cannot run at all. Regex flags (/i) are
 * dropped from the schema too, so they silently change what clients accept.
 */
test('regex patterns in server code are RE2-compatible and flag-free', () => {
  const root = path.resolve(import.meta.dirname, '..', 'server');
  const bad: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (p.endsWith('.ts')) {
        fs.readFileSync(p, 'utf8').split('\n').forEach((line, i) => {
          for (const m of line.matchAll(/\.regex\(\s*\/((?:\\.|[^/\\])+)\/([a-z]*)/g)) {
            if (/\(\?[=!<]|\\[1-9]|\\k</.test(m[1]) || m[2]) bad.push(`${path.relative(root, p)}:${i + 1} /${m[1]}/${m[2]}`);
          }
        });
      }
    }
  };
  walk(root);
  assert.deepEqual(bad, []);
});
