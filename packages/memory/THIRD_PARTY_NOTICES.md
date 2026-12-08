# Third-party notices — @teambot/memory

## Hermes Agent (Nous Research) — MIT License

Ported (Python → TypeScript, adapted) into:

- `src/markdown.ts` — from `tools/memory_tool_store.py`: `§`-delimited entry format, BOM-tolerant strict-UTF-8 reads,
  refusing to treat an unreadable file as empty, atomic temp-file + rename writes.
- `src/core.ts` (`editCore`) — from `tools/memory_tool_store.py`: atomic add/patch/remove batch checked against the
  final char budget, idempotent duplicate add, refusing to empty a store, over-budget errors with the current entries.
- `src/match.ts` — from `tools/memory_tool_store.py`: tolerant old_text matching, ambiguity detection, closest
  entries, span counting.
- `src/threats.ts` — from `approval/threat_patterns.py`: a subset of the injection / exfiltration patterns and the
  invisible-unicode check.
- `src/tools.ts` — the `memory` tool contract (target + operations) from `tools/memory_tool.py`.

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

## sqlite-vec (Alex Garcia) — MIT OR Apache-2.0

Used as an npm dependency (loadable SQLite extension), not copied.
