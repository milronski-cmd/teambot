# evals - integration v2

## Change for contracts v2
- Platform tool ids from `PLATFORM_TOOLS`; delete `TOOL_ALIASES`. Scripted models use the real input shapes:
  delegation = `task_report` with outcome `delegate` and `subtasks: SubtaskSpec[]`; finish = `task_report` with a
  TaskOutcome; `council_deliberate`, `change_propose`, `skill_load`, `skill_feedback`, `memory_search`, `notify`.
  Tool evidence references call ids (the handlers check them).
- Memory capture scripts return `CapturedFacts` (`{ items: [...] }`) and `CaptureVerdicts`; delete the local
  CapturedFact.
- Injectable clock: pass `now` to the services to backdate history (markApplied 10 days ago, journal entries).
- Write `EvalSummary` (with `EvalMetric[]`) next to the full report; the server serves the newest one at
  GET /evals/latest. Delete the local EvalReport/MetricResult duplicates that are now in contracts (keep the full
  report type locally).
- Scorers rely on the trace guarantees in the header of `events.ts` (one publisher per event).
- Build services through the wiring function apps/server exports (same composition as the real engine) with a
  scripted ModelGateway; reference fakes stay test-only.

## Finish in-package
- A `requireAll` option that fails the run when scenarios are skipped because a service is missing.
- Resolve `@now` in checks with the injected clock.
- Report retention: keep the newest 50 reports.
- Close a services factory after a timeout; a throwing `onScenario` stops the other workers.
