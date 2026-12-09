# council (createDecisionCouncil, createChangeLedger) - integration v2

## Change for contracts v2
- Decision: `warnings` (replace the local `CouncilDecision`), `approvalId`, status `needs-data` (instead of storing
  needs-data as rejected). Proposal `recommendedOptionIndex` and `Option.isUserIdea` replace text matching for
  `contradictsUser` and the recommended option.
- `records(filter)` -> `DecisionRecord { decision, proposal, critique }`; `list(filter)`.
- Decisions that need the person become an Approval of kind `decision` with payload `{ decisionId }`. Subscribe to
  `approval.resolved` for that kind and decide the Decision (approved -> approved, denied/expired -> rejected),
  publish `decision.decided`.
- Ledger:
  - `authorize(id, { agentId, taskId })` implements the rule in services.ts (proposer only; `proposed` any time;
    `applied`/`measuring` only within the same task; refused when another change of the same resource and kind was
    applied after this record was created). The gate calls it before every requiresChangeProposal call.
  - `get(id)`, `stats(filter)` -> ChangeLedgerStats, `list({ agentId })`.
  - `markApplied(id, baseline?)`: idempotent, enqueues `JOB_KIND.changeMeasure` (payload `{ changeId }`) at
    measureAt. Called by the gate only.
  - `evaluate(id, result, { baseline, evidence })`: stores `result`, `verdict`, `measuredAt`; revert creates the
    rollback task (`rollbackTaskId`); lesson to memory; publishes `change.recorded` and `change.measured`.
  - Rejected records are valid ChangeRecords now: publish `change.recorded` with `rejectionCode` (no more `system`
    event), `necessity` on the record (move from local columns).
  - `metricDirection` and `baseline` come from the proposal; keep the name-based guess only as fallback.
- Platform tools you own (new): `change_propose`, `change_evaluate`, `council_deliberate` (all internal, base).
  Check tool evidence with `ctx.lookupCall` and stamp `at` from the recorded call (closes the cooldown "new data"
  hole). `change_evaluate` is for the owning agent in a `change-measure` task: `{ changeId, value?, evidence }`.
- The measure hook (`deps.measure`) is wired by the composition root to the latest KpiReading for the same metric
  after measureAt; without a reading the job creates the `change-measure` task.

## Finish in-package
- Necessity check: add the "critic on the same provider" warning, like the council does.
- `providerFamily`: recognise open-model hosts (groq, together, fireworks, deepinfra, ollama) by model family.
- Limits on `list()`/`entries()`/`stats()` queries (indexed, newest first).
- A council scenario in `evals/` is the evals package's job; keep unit tests here.
