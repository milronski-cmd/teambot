# memory (createMemoryService, createMemoryTools) - integration v2

## Change for contracts v2
- `embed` returns `Embeddings { vectors, model }`: store the model id with each vector, compare only vectors of the
  same model, re-embed lazily after a model change. Pass `kind: "query"` for searches, `"passage"` for items.
- `write`/`supersede` take `MemoryDraft` (input type, defaults optional).
- `contextFor(agent, query, { maxTokens, sessionId })`: freeze the profile/core snapshot per sessionId (task id for
  tasks, thread id for chats) instead of per agent with an idle refresh.
- `history(itemId)`, `undoBatch(batchId, actor)` and `dream(): DreamResult` (with `batchId`) are contract methods;
  `MemoryJournalEntry.batchId` is in the contract. `entities`, `upsertEntity`, `editCore`, `coreEntries` stay on
  `TeamBotMemory`.
- `captureFromTurn` uses `CapturedFacts` and `CaptureVerdicts` from contracts (delete the local schemas; evals
  scripts follow the same shape).
- Tools: `memory` and `memory_save` are action `internal`; `memory_search`, `memory_source` read; all base. No
  `reads-untrusted` capability on memory_search: web-sourced items are fenced as untrusted in results and in
  `contextFor`, injection-flagged items are never returned.
- Actors via `actor.*`; "who may store forgotten text again" uses `isPersonActor`.
- `MemorySearch.agentId` = search as this agent (other agents' private items hidden); empty query = most recent.
- `dream()` runs as the system job `memory.dream` registered by the composition root (nightly routine).

## Finish in-package
- Serialize `captureFromTurn` per agent, and compute the vector of a new candidate before the next duplicate check,
  so two paraphrases in one turn are not both stored.
- Promotion needs uses on at least two distinct days (not three recalls in one busy conversation).
- Undo of a core `delete` respects the char budget (refuse with a clear error when it would overflow).
- `renderFile` failing after the commit: log and retry on the next write, do not fail the call.
- Repo keyword helpers swallow only FTS syntax errors, not every SQL error.
