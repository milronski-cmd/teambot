# knowledge (createKnowledgeService) - integration v2

## Change for contracts v2
- Watcher routines use `Routine.job = { kind: JOB_KIND.knowledgeWatch, payload: { watcherId } }` without agentId.
  Delete the `taskType "knowledge.watch"` / `rtn_knowledge_<id>` convention.
- New contract methods: `removeWatcher(id)` (also removes its routine), `get(itemId)`, `act(proposalId, action)`:
  - approve -> activate per the LearningProposal rules: lesson/memory -> `MemoryService.write` (actor
    `system:knowledge`), skill-patch -> `SkillService.proposeVersion` (shadow), new-skill -> `SkillService.create`
    (never with requiredForTaskTypes);
  - reject -> status rejected; rollback -> forget the memory item or roll back the skill version.
  `confirm` and `recordOwnResult` stay internal.
- LearningProposal: `runId` optional, `source` run|forwarded, `target`. Delete the `fwd_<hash>` pseudo run ids.
- `Watcher.trust` sets the starting trust; store `KnowledgeItem.sourceTrust` (the source's own trust) separately.
- Publish `knowledge.added { itemId, watcherId, agentIds }`.
- `embed` returns `Embeddings`; store the model id with the vectors.
- New platform tool `knowledge_search` (read, base) with capability `reads-untrusted` (knowledge comes from the web).

## Finish in-package
- SSRF: refuse loopback, private, link-local and ULA addresses (after DNS resolution) for forwarded links and
  watchers.
- Decode responses with the charset from the Content-Type header or the document.
- google-updates: process each feed on its own, one failing feed does not drop the other.
- Search with embeddings: cap the candidate rows and select only the current model's vectors.
