# @teambot/memory

Implements `MemoryService` (`packages/contracts/src/services.ts`, types in `memory.ts`): long-term memory for
agents and teams, with Markdown as the source of truth for profile and core memory, a SQLite mirror with FTS5 and
vectors, hybrid recall within a token budget, post-turn capture, nightly "dream" maintenance, a journal with undo,
supersede instead of delete, and real forgetting.

```ts
import { createMemoryService, createMemoryTools } from "@teambot/memory";

const memory = createMemoryService({ db, models, events, agents, now });       // only db is required
const context = await memory.contextFor(agent, userMessage, { sessionId });  // string[] for RunRequest.context
await memory.captureFromTurn(agent, transcript, runId);                      // after the turn (and before compaction)
await memory.dream();                                                         // system job memory.dream, nightly
for (const t of createMemoryTools(memory)) gate.register(t.descriptor, t.handler, t);
```

## Deps (`createMemoryService(deps)`)

| Dep | Type | Required | Used for |
|---|---|---|---|
| `db` | `Db` (`@teambot/store`) | yes | Tables under migration namespace `memory`. |
| `models` | `ModelGateway` | no | `embed()` for semantic search and dedupe; `generate({ role: "cheap" })` for capture, contradiction check, episode → lesson and core consolidation. Without it: keyword search only, and capture keeps only direct user corrections. |
| `events` | `EventBus` | no | One `memory.written` event per journal entry. |
| `agents` | `Pick<AgentRegistry, "get">` | no | An agent's team when searching as that agent (`MemorySearch.agentId`). Without it an agent sees global and its own private items, no team items. |
| `memoryDir` | `string` | no | Markdown files; default `TEAMBOT_HOME/memory`. |
| `promptsDir` | `string` | no | Default `<repo>/prompts/memory`. |
| `vector` | `"auto" \| "js" \| { extensionPath }` | no | `auto` loads the `sqlite-vec` extension when it loads, else cosine in JS over the same Float32 blobs. |
| `limits` | `Partial<MemoryLimits>` | no | See `DEFAULT_LIMITS`: char limits (core 2,200, profile 1,375 like Hermes), similarity thresholds, context budget (2,500 tokens), snapshot idle gap (5 min), promotion (3 uses on 2 distinct days), consolidation (at 90% of a file), journal retention (365 days), fade (180 days), embedding timeout (10 s; a slow or hung embedder means keyword-only search for a minute instead of a stuck turn). |
| `now` | `Clock` | no | Every stored time comes from it (default `systemClock`). |
| `log` | function | no | `info`/`warn`/`error` lines. |

`createMemoryTools(memory, { promptsDir? })` returns `{ descriptor, handler }[]` for the ToolGate, all `base`,
actions from `PLATFORM_TOOLS`: `memory` (Hermes-style batch edit of the bounded core: `user` / `memory` / `team`,
action `internal`), `memory_save` (`internal`), `memory_search` (`read`), `memory_source` (`read`, "why do I know
this?"). Descriptions come from `prompts/memory/tools.md`. Writes are journaled as `actor.agent(id)`.

Besides `MemoryService` the returned `TeamBotMemory` has `search(q, { excludeUntrusted })`, `editCore`,
`coreEntries`, `entities`, `upsertEntity`, `syncFiles`, `refreshSnapshot(sessionId?)`, `flush`, `pendingFiles`,
`flagged`, `vectorBackend`, `limits` and `clock`.

Errors are `MemoryError` (extends `ServiceError`): `not-found` 404; `over-budget`, `conflict`, `cannot-undo`,
`forgotten` 409; everything else (`invalid`, `threat`, `session-log`, `imperative`, `no-match`, ...) 400. `detail` carries the data the agent or dashboard
needs (current entries and usage for `over-budget`).

## How it works

**Storage.** `USER.md` (profile), `MEMORY.md` (shared core), `teams/<teamId>/MEMORY.md`, `agents/<agentId>/MEMORY.md`.
Entries are separated by a line with `§` (Hermes format) and carry an id marker `<!-- mem_… -->`. Hand edits win:
before every read or write of a file it is re-read; changed, new and removed entries become journaled
`update`/`create`/`delete` entries (actor `user`). An entry typed without an id marker is matched to an existing
entry with the same text before it is stored as new. An existing file that cannot be decoded is never treated as
empty. Everything else (facts, entities, episodes, lessons, knowledge) lives in SQLite only: `memory_items`,
`memory_fts` (FTS5, `unicode61 remove_diacritics 2`), `memory_vectors` (Float32 blob plus the embedding model that
made it), `memory_entities` + `memory_item_entities`, `memory_journal`, `memory_forgotten` (content hashes),
`memory_files`.

**A file that cannot be written** (locked by an editor, read-only, disk full) does not fail the change: SQLite is
committed, the error is logged once, the file is listed in `pendingFiles()`, and it is written again after the next
memory write. If the person edited that file in the meantime, the merge is three-way against what was on disk:
their changes win, entries they did not touch get the waiting changes, entries removed in SQLite are not brought back.

**Bounded core with an acceptance check.** Profile/core writes are refused when they exceed the char budget
(the error lists the current entries, like Hermes), or when the text reads like a session log/task progress or an
instruction ("Always answer briefly" → rephrase as "The user prefers short answers"), or matches an injection
pattern. This is the fix for Hermes issue #135039 (memory turning into a second session log with imperative text).
Hand edits bypass the check; the user owns the files. Entries may not contain a `§` line or an id marker (they would
split or hijack entries on the next read). A private/team core entry needs its agent/team id, and that id must be a
safe folder name; otherwise the write is refused (it never falls back to the shared `MEMORY.md`).

**Embeddings.** Items are embedded with `kind: "passage"` in the background, searches with `kind: "query"`. Every
vector is stored with the model `embed()` reported, and only vectors of the current model are compared. When the
model changes (a new local model, another provider) the change is logged and stored items are re-embedded lazily;
until then search falls back to keywords for the items without a current vector. A call that throws, returns the
wrong number of vectors or takes longer than `embedTimeoutMs` (aborted through `signal`) counts as an outage:
keyword-only for a minute, then a retry. A search waits for pending item embeddings at most 3 s, in parallel with
embedding the query.

**Search** (`search`, and recall inside `contextFor`): FTS5 candidates scored by IDF-weighted query coverage (a match
on a word most memories share counts for little) + embedding cosine (multilingual through `ModelGateway.embed`),
times confidence, recency (half-life 60 days), kind weight (lessons up) and pinned; entity expansion (entities named
in the query, their related entities, and the entities of the top hits); de-duplication; cut to `limit` and
`maxTokens`. Superseded/expired items only with `includeExpired`. An empty query returns the most recent items.
`agentId` means "search as this agent": global + its private + its team's items (team from the registry);
`scope` only narrows that, it never widens it. `projectId` keeps unscoped items plus that project's items. Without
`agentId` (the person, the dashboard) everything is visible. FTS syntax errors in odd queries are swallowed; any
other SQL error is thrown.

**Untrusted content.** Content that matches injection patterns is stored but flagged: it is never recalled, and the
agent tools never return it (`memory_source` answers `not-found`). Items whose source is the web are fenced: in
`contextFor` they go into an `<untrusted-memory>` block inside the recall, in `memory_search`/`memory_source`
results their content is wrapped and marked `untrusted: true`, with a note. Memory tags inside stored text are
neutralized so it cannot close a fence. A web-sourced fact is never promoted into the (unfenced) core snapshot.

**contextFor(agent, query, { maxTokens = 2500, sessionId })** returns `[snapshot?, recall?]`. The snapshot (profile
+ agent, team and shared core) is frozen per session (task id for tasks, thread id for chats) while its turns keep
coming within 5 minutes, so the prompt cache stays valid; after an idle gap or `refreshSnapshot(sessionId)` the next
turn gets a fresh one. Without a `sessionId` every call is fresh. At most 500 sessions are kept (least recently
used dropped). Recall is fenced as reference data, not instructions, and lists kind, id, source (with URL), date
and confidence. Nothing relevant → no recall block; nothing stored → `[]`.

**captureFromTurn** skips trivial turns without a model call. The cheap model proposes `CapturedFacts` (the prompt
says an empty list is the normal answer); candidates that do not match the schema are dropped one by one. Captures
of one agent run in order, and the store phase of all captures runs one at a time; each stored candidate is
embedded before the next duplicate check, so two paraphrases in one turn (or two concurrent turns) are stored once.
A candidate is dropped if forgotten before, an injection, or a duplicate (same hash, embedding similarity ≥ 0.92
with the same numbers, or keyword overlap without embeddings). Related facts go through the contradiction prompt
(`CaptureVerdicts`): `updates`/`contradicts` → supersede (old gets `validUntil` + `supersededBy`; the new version
takes the old one's scope, so a shared fact corrected in one agent's chat stays shared; a core entry is replaced in
its own file), unless an agent's guess would override something the user said. User corrections become lessons
(confidence ≥ 0.85); without a model a correction is kept verbatim as a lesson. Facts about the user are stored as
facts tagged `about-user`; `dream()` promotes stable ones into `USER.md`. Entities named by a candidate are created
only when the candidate is stored. Capture writes as `system:memory`. Episodes are events: they are compared only with
episodes in the same scope from the last 2 days (a second run of the same task telling the same event again), where
`duplicate` drops the new one and `updates` supersedes the old one; older episodes are other events.

**remember(draft, actor)** is `write()` with the same dedupe (`storeChecked` in `capture.ts`), limited to the draft's
own scope: it returns `{ item, stored }`, where `stored: false` means an existing item already says it. The knowledge
package activates learned lessons and memories through it, so two runs that learn the same lesson store it once.

**dream()** returns `DreamResult` and is one journal batch (`undoBatch(batchId)` reverts the night):
1. merge duplicates (never episodes, never facts that differ in a number);
2. re-check similar facts with the model (newer wins, user facts beat agent facts);
3. fade unused unpinned items after 180 days (`validUntil`, tag `faded`);
4. promote facts recalled ≥ 3 times on ≥ 2 distinct days, confidence ≥ 0.7, not web-sourced, into core memory /
   `USER.md` (acceptance check and budget apply; a fact the file already holds is merged into that entry);
5. turn groups of episodes into lessons;
6. consolidate core files at ≥ 90% of their limit: the cheap model proposes merged/shortened entries
   (`prompts/memory/consolidate.md`), which are applied only when every entry is covered exactly once, no number is
   lost, each new entry passes the acceptance check and the file gets shorter. Replaced entries are superseded
   (tag `merged`), so the night can be undone. A file that did not change since the last attempt is not sent again.

Then housekeeping outside the batch: journal entries older than `journalRetentionDays` are pruned (the newest entry
of every existing item is kept, so its last change stays undoable), and implicit entities nothing links to are
removed. A night with nothing to do changes nothing.

**Journal and undo.** Every change is a `MemoryJournalEntry` with before/after and, for dream, `batchId`;
`history(itemId)` lists an item's entries, newest first. `undo` refuses when the item changed after the entry, when
the newer version of a superseded item changed since, when the restored text would push a bounded file over its
limit (`over-budget`, with the numbers: "Undo would put agents/agt_x/MEMORY.md at 2310/2200 chars; remove or shorten entries first") and when the
same text is already in the file (`conflict`). `forget` is a real delete: row, FTS row (plus FTS `optimize`), vector
row, entity links, Markdown entry and the content in earlier journal snapshots (with `secure_delete` on and a WAL
checkpoint); a content hash is kept so capture, `dream()` and agent tools never store it again. Only a person
(`isPersonActor`: `user`, `user:<device>`, a paired `channel:*` sender) may store forgotten text again. `forget`
cannot be undone; agent removals through the `memory` tool are undoable `delete`s.

**Entities.** `upsertEntity` (explicit, kept for good) also adds the entity to the `entityIds` of existing items that
name it. Entities created implicitly (capture, `entityIds` by name) are removed when nothing links to them any more.

## Tests and benchmark

`pnpm vitest run packages/memory` (fakes only, temp `TEAMBOT_HOME`, `Db.memory()`).

`test/bench.test.ts` with `test/bench/fixtures.ts`: 18 memories, 20 retrieval queries (Dutch and English, mostly
cross-language), 3 updates, 5 contradiction cases, 3 forgetting cases, run with a deterministic fake multilingual
embedder (`test/helpers.ts`). Current result: recall@3 1.00, MRR 1.00, contradiction 5/5, update 3/3, forgetting 3/3.
The test fails below recall@3 0.95 / MRR 0.9. It measures the pipeline, not a real embedding model.

`test/live.test.ts` checks the same retrieval and the similarity thresholds against a real local embedding model
when one answers on a loopback URL, and skips otherwise:

```sh
TEAMBOT_LIVE_BASE_URL=http://127.0.0.1:18434/v1 TEAMBOT_LIVE_API_KEY=… TEAMBOT_LIVE_EMBED_MODEL=… pnpm vitest run packages/memory/test/live.test.ts
```

It prints recall@3/MRR with the default limits and the similarity spread (query → relevant vs. other items,
paraphrase pairs, update pairs) next to `semanticMinScore`, `relatedSimilarity` and `duplicateSimilarity`, and fails
when the defaults do not fit the model (recall@3 below 0.8, a paraphrase below `relatedSimilarity`, an update with
the same numbers at or above `duplicateSimilarity`).

## Reused code

- Hermes Agent (MIT, Copyright (c) 2025 Nous Research), ported to TypeScript: the bounded `§`-delimited entry store
  and its safety rules (`tools/memory_tool_store.py` → `src/markdown.ts`, `src/core.ts` `editCore`), old_text matching
  (`src/match.ts`), the injection patterns (`approval/threat_patterns.py` → `src/threats.ts`), the tool contract
  (`tools/memory_tool.py` → `src/tools.ts`). Ideas only from `agent/memory_manager.py` (fenced recall block) and
  `tools/session_search_tool.py` (FTS query safety: we quote every term instead). See `THIRD_PARTY_NOTICES.md`.
- `sqlite-vec` (npm dependency, MIT/Apache-2.0) for cosine distance in SQL when the extension loads.
- Mechanisms (no code) from OpenClaw (dreaming, promotion gates, forget with provenance), OpenMausBot (recall fenced
  as "not instructions", forgotten content not re-learned), Bloks (journal with undo, undo of a whole night).

## Needs other packages

- Composition root: register `dream()` as the system job `JOB_KIND.memoryDream` (nightly routine); take the
  single-instance lock on `TEAMBOT_HOME` (memory assumes one process writes the Markdown files).
- Engine/orchestrator: pass `sessionId` (task id or thread id) to `contextFor`; without it the snapshot is rebuilt
  every turn (correct, but no prompt-cache benefit).
- Server/dashboard: map `MemoryError` through `errorStatus`; journal with the `actor.*` names (`user` for the
  dashboard, so "store forgotten text again" works for the person).
- Evals: `evals/src/scenarios/memory.ts` and its reference services still script capture as `{ facts }`; the
  contract shape is `CapturedFacts { items }` (with `responseSchema` key `items`).
- Re-verifying stale facts against their sources needs tools (web fetch, Search Console) through the ToolGate; dream
  has no tool access, so it only fades and re-checks facts against each other.

## Not done (deliberately)

- Thresholds (`semanticMinScore` 0.35, duplicate 0.92, related 0.6) are not yet tuned on a real model: the local
  llama.cpp server needs an API key that tests must not read from the user's config. Run `test/live.test.ts` with
  the key to check them.
- No ANN index: vector search is brute force (sqlite-vec `vec_distance_cosine` in SQL, or JS), fine for tens of
  thousands of items, not millions.
- No LLM/cross-encoder rerank; the rerank is the scoring formula plus de-duplication.
- Daily notes / per-task working memory (OpenClaw `memory/YYYY-MM-DD.md`) are not implemented; that is
  engine/orchestrator state, episodes cover the durable part.
- No per-customer dossier structure beyond `scope.projectId`; no sharing rights beyond private/team/global (that
  would be a contract change).
- No "memory pressure" handling for very long recall items beyond truncating a line to 500 chars.
