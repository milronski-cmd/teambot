# @teambot/memory

Implements `MemoryService` (`packages/contracts/src/services.ts`, types in `memory.ts`): long-term memory for
agents and teams, with Markdown as the source of truth for profile and core memory, a SQLite mirror with FTS5 and
vectors, hybrid recall within a token budget, post-turn capture, nightly "dream" maintenance, a journal with undo,
supersede instead of delete, and real forgetting.

```ts
import { createMemoryService, createMemoryTools } from "@teambot/memory";

const memory = createMemoryService({ db, models, events, agents });   // only db is required
const context = await memory.contextFor(agent, userMessage);          // string[] for RunRequest.context
await memory.captureFromTurn(agent, transcript, runId);               // after the turn (and before compaction)
await memory.dream();                                                  // nightly routine
for (const t of createMemoryTools(memory)) gate.register(t.descriptor, t.handler);
```

## Deps (`createMemoryService(deps)`)

| Dep | Type | Required | Used for |
|---|---|---|---|
| `db` | `Db` (`@teambot/store`) | yes | Tables under migration namespace `memory`. |
| `models` | `ModelGateway` | no | `embed()` for semantic search and dedupe; `generate({ role: "cheap" })` for capture, contradiction check and episode → lesson. Without it: keyword search only, and capture keeps only direct user corrections. |
| `events` | `EventBus` | no | One `memory.written` event per journal entry. |
| `agents` | `Pick<AgentRegistry, "get">` | no | Resolves an agent's team when `search()` gets only `agentId`. |
| `memoryDir` | `string` | no | Markdown files; default `TEAMBOT_HOME/memory`. |
| `promptsDir` | `string` | no | Default `<repo>/prompts/memory`. |
| `vector` | `"auto" \| "js" \| { extensionPath }` | no | `auto` loads the `sqlite-vec` extension when it loads, else cosine in JS over the same Float32 blobs. |
| `limits` | `Partial<MemoryLimits>` | no | Char limits (core 2,200, profile 1,375 like Hermes), similarity thresholds, budget, snapshot idle time, promotion/fade rules, embedding timeout (10 s; a slow or hung embedder means keyword-only search for a minute instead of a stuck turn). See `DEFAULT_LIMITS`. |
| `now`, `log` | functions | no | Clock (tests) and logging. |

`createMemoryTools(memory, { promptsDir? })` returns `{ descriptor, handler }[]` for the ToolGate:
`memory` (Hermes-style batch edit of the bounded core: `user` / `memory` / `team`), `memory_search`,
`memory_save`, `memory_source` ("why do I know this?"). Descriptions come from `prompts/memory/tools.md`.

The returned object also has: `editCore`, `coreEntries`, `undoBatch`, `history`, `entities`, `upsertEntity`,
`syncFiles`, `refreshSnapshot`, `flush`.

## How it works

**Storage.** `USER.md` (profile), `MEMORY.md` (shared core), `teams/<teamId>/MEMORY.md`, `agents/<agentId>/MEMORY.md`.
Entries are separated by a line with `§` (Hermes format) and carry an id marker `<!-- mem_… -->`. Hand edits win:
before every read or write of a file it is re-read; changed, new and removed entries become journaled
`update`/`create`/`delete` entries (actor `user:file`). An existing file that cannot be decoded is never treated as
empty. Everything else (facts, entities, episodes, lessons, knowledge) lives in SQLite only: `memory_items`,
`memory_fts` (FTS5, `unicode61 remove_diacritics 2`), `memory_vectors` (Float32 blobs per embedding model),
`memory_entities` + `memory_item_entities`, `memory_journal`, `memory_forgotten` (content hashes), `memory_files`.

**Bounded core with an acceptance check.** Profile/core writes are refused when they exceed the char budget
(the error lists the current entries, like Hermes), or when the text reads like a session log/task progress or an
instruction ("Always answer briefly" → rephrase as "The user prefers short answers"), or matches an injection
pattern. This is the fix for Hermes issue #135039 (memory turning into a second session log with imperative text).
Hand edits bypass the check; the user owns the files. Entries may not contain a `§` line or an id marker (they would
split or hijack entries on the next read). A private/team core entry needs its agent/team id, and that id must be a
safe folder name; otherwise the write is refused (it never falls back to the shared `MEMORY.md`).

**Search** (`search`, and recall inside `contextFor`): FTS5 candidates scored by IDF-weighted query coverage (a match
on a word most memories share counts for little) + embedding cosine (multilingual through `ModelGateway.embed`),
times confidence, recency (half-life 60 days), kind weight (lessons up) and pinned; entity expansion (entities named
in the query, their related entities, and the entities of the top hits); de-duplication; cut to `limit` and
`maxTokens`. Superseded/expired items only with `includeExpired`. Visibility: global + the agent's private + its
team's items; `projectId` keeps unscoped items plus that project's items. Content that matches injection patterns is
stored but marked untrusted; it is never auto-recalled and `memory_search` (the agent tool) does not return it either.

**contextFor(agent, query, maxTokens = 2500)** returns `[snapshot?, recall?]`. The snapshot (profile + agent, team
and shared core) is frozen per agent while turns keep coming within 5 minutes (prompt cache stays valid) and
refreshes after an idle gap or `refreshSnapshot()`, so learning shows up without the weeks-long lag of Hermes' per-session
snapshot. Recall is fenced as reference data, not instructions, and lists kind, id, source, date and confidence.
Nothing relevant → no recall block; nothing stored → `[]`.

**captureFromTurn** skips trivial turns without a model call. The cheap model proposes candidates (the prompt says
an empty list is the normal answer). Each is dropped if forgotten before, an injection, or a duplicate (same hash,
embedding similarity ≥ 0.92 with the same numbers, or keyword overlap without embeddings). Related facts go through
the contradiction prompt: `updates`/`contradicts` → supersede (old gets `validUntil` + `supersededBy`; the new version takes the old
one's scope, so a shared fact corrected in one agent's chat stays shared; a core entry is replaced in its own file), unless an agent's guess would override something the user said. User corrections
become lessons (confidence ≥ 0.85); without a model a correction is kept verbatim as a lesson. Facts about the user
are stored as facts tagged `about-user`; `dream()` promotes stable ones into `USER.md`.

**dream()** is one journal batch (`undoBatch(batchId)` reverts the night): merge duplicates (never episodes, never
facts that differ in a number), re-check similar facts with the model (newer wins, user facts beat agent facts),
fade unused unpinned items after 180 days (`validUntil`, tag `faded`), promote facts recalled ≥ 3 times (a fact the file already holds is merged into that entry instead) into core
memory / `USER.md` (acceptance check and budget apply), and turn groups of episodes into lessons. A night with
nothing to do changes nothing.

**Journal and undo.** Every change is a `MemoryJournalEntry` with before/after. `undo` refuses when the item changed
after the entry. `forget` is a real delete: row, FTS row (plus FTS `optimize`), vector row, entity links,
Markdown entry and the content in earlier journal snapshots (with `secure_delete` on and a WAL checkpoint); a
content hash is kept so capture, `dream()` and agent tools never store it again (only the user can). `forget` cannot be undone; agent removals through the
`memory` tool are undoable `delete`s.

## Benchmark

`test/bench.test.ts` with `test/bench/fixtures.ts`: 18 memories, 20 retrieval queries (Dutch and English, mostly
cross-language), 3 updates, 5 contradiction cases, 3 forgetting cases, run with a deterministic fake multilingual
embedder (`test/helpers.ts`). Current result: recall@3 1.00, MRR 1.00, contradiction 5/5, update 3/3, forgetting 3/3.
The test fails below recall@3 0.95 / MRR 0.9. It measures the pipeline, not a real embedding model.

## Reused code

- Hermes Agent (MIT, Copyright (c) 2025 Nous Research), ported to TypeScript: the bounded `§`-delimited entry store
  and its safety rules (`tools/memory_tool_store.py` → `src/markdown.ts`, `src/core.ts` `editCore`), old_text matching
  (`src/match.ts`), the injection patterns (`approval/threat_patterns.py` → `src/threats.ts`), the tool contract
  (`tools/memory_tool.py` → `src/tools.ts`). Ideas only from `agent/memory_manager.py` (fenced recall block) and
  `tools/session_search_tool.py` (FTS query safety: we quote every term instead). See `THIRD_PARTY_NOTICES.md`.
- `sqlite-vec` (npm dependency, MIT/Apache-2.0) for cosine distance in SQL when the extension loads.
- Mechanisms (no code) from OpenClaw (dreaming, promotion gates, forget with provenance), OpenMausBot (recall fenced
  as "not instructions", forgotten content not re-learned), Bloks (journal with undo, undo of a whole night).

## Contract proposals

Kept local, see the final report: `contextFor` needs a session/thread id to freeze the snapshot per session (now
frozen per agent with an idle timeout); `MemoryJournalEntry` needs `batchId` (dream undo); `MemoryService` should
expose entities (`Entity` exists but has no service methods), `undoBatch` and `history`; `ActionKind` has no kind for
internal memory writes (the `memory`/`memory_save` tools are `write`, which defaults to "ask").

## Nog niet gedaan

- No real embedding or cheap model in tests (fakes only); thresholds (`semanticMinScore` 0.35, duplicate 0.92,
  related 0.6) are not yet tuned on a real multilingual model. No live check against a local model.
- No ANN index: vector search is brute force (sqlite-vec `vec_distance_cosine` in SQL, or JS), fine for tens of
  thousands of items, not millions.
- No LLM/cross-encoder rerank; the rerank is the scoring formula plus de-duplication.
- `dream()` does not re-verify stale facts against their sources with tools, and does not consolidate core memory
  that is near its limit (it only skips promotions that do not fit).
- Daily notes / per-task working memory (OpenClaw `memory/YYYY-MM-DD.md`) are not implemented; episodes cover the
  durable part.
- No per-customer dossier structure beyond `scope.projectId`; no sharing rights beyond private/team/global.
- Entity links added after the fact (`upsertEntity` backfill) are in the link table but not in the item's
  `entityIds`.
- Concurrent writers to the same Markdown file from two processes are not locked (single engine process assumed).
- No "memory pressure" handling for very long recall items beyond truncating a line to 500 chars.
- `memory_journal` and `memory_entities` are never pruned (entities named by capture stay even when the candidate was
  dropped as a duplicate). Undo of a `delete` restores a core entry without the char-budget check.
- Every auto-recall counts as a use, so facts recalled in one busy conversation can reach the promotion threshold
  (3) in one day; promotion has no "distinct days/queries" gate yet.
- Whether a write may store forgotten text again depends on the actor name (`user` / `user:*`); the dashboard must
  use that convention.
