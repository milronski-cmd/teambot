# Third-party notices: @teambot/skills

## Hermes Agent (MIT)

Designs, rules and logic ported from Python to TypeScript (no code copied verbatim):

| Our file | Ported from (hermes-agent) | What |
|---|---|---|
| `src/scanner.ts` | `tools/skills_guard.py` | Threat pattern table (exfiltration, prompt injection, destructive commands, persistence, network, obfuscation, execution, traversal, mining, supply chain, privilege escalation, hardcoded secrets), invisible-unicode check, padded-code check, NUL-byte / invalid UTF-8 views, structural checks (binaries, file count/size, symlink escape), severity → verdict rule, Markdown demotion of `sudo` / bind-all notes |
| `src/scanner.ts` (`introducedFindings`) | `tools/skill_manager_scan.py` | Only findings a write introduces count, keyed by file, rule, severity and source line instead of line number |
| `src/audit.ts` | `tools/skills_ast_audit.py` | Dynamic-loading audit: `__import__` / `getattr` with non-literal names, `importlib.import_module`, `import importlib`, `__dict__[<computed>]`, computed `exec`/`eval`. Hermes walks the Python AST; this port works on a token stream that skips comments and string contents. The JavaScript checks (`new Function`, computed `eval`, `import()`, `require()`) are our own |
| `src/frontmatter.ts` | `agent/skill_utils.py` (`parse_frontmatter`) | BOM stripping, `---` fence parsing, key/value fallback on malformed YAML |
| `src/service.ts` (curation, archive rules) | `agent/curator.py`, `tools/skill_usage.py` | Only curator-managed skills are touched; never delete, only archive (recoverable); pinned skills and skills used by scheduled jobs are protected; never-used young skills are not archived |
| `src/service.ts` (load, references) | `tools/skills_tool.py` (`skill_view`, linked files) | Progressive disclosure: index → SKILL.md body → files under references/, scripts/, assets/, templates/ |
| `src/folder.ts` (`contentDigest`) | `tools/skills_guard.py` (`_content_digest`) | Content hash over (POSIX relative path, bytes) ordered by path string |
| `src/installer.ts` (skills.sh) | `tools/skills_hub_skillssh.py` | skills.sh page → GitHub repo resolution: standard skill folders (`skills/`, `.agents/skills/`, `.claude/skills/`) tried first, then a tree search by folder name; search API `api/search?q=` |
| `src/installer.ts` (ClawHub) | `tools/skills_hub_clawhub.py` | ClawHub API v1: skill detail with nested `skill` payload coercion, owner check, latest version from `latestVersion` / `tags.latest` / versions list, `download?slug&version` archive with a fallback to the version's file list, listing search |

Our own additions in those files are marked "(teambot)" (Windows/PowerShell and TeamBot-vault rules) or are new
(shadow versions with a z-test judgement, trigger evals, verified merges with successor records, run-trace loads,
version file snapshots, the ZIP reader in `src/zip.ts`, candidate comparison).

```
MIT License

Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## OpenMausBot (Apache-2.0)

Not used: no code from OpenMausBot is included in this package.

## npm dependencies

- `yaml` (ISC) for SKILL.md front matter.
- `zod` (MIT).
