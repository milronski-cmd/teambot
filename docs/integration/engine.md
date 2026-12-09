# engine (createAgentRuntime) - integration v2

## Change for contracts v2
- `AgentRuntime.start(req)` returns `{ run, done }` (the persisted Run, not only its id); `run(req)` is
  `start(req).done`. Drop `RunRequest.runId` (the runtime assigns ids). `list()` takes `limit`; answer it from an
  indexed query, not by parsing every run.
- `Run.report` is the contract `RunReport` (replace the local `TaskReport`/`EngineRun`); `Run.output` = final
  assistant text capped at 20k; `Run.usage` and `model` are saved after every step and published as `run.updated`
  (also on every status change). `run.started` is published before `start` returns; `done` resolves after
  `run.finished`.
- Platform tools: the engine owns only `task_report` and `ask_user` (`PLATFORM_TOOLS`, action `internal`, base).
  Delete the engine's own `skill_load`, `skill_feedback`, `memory_search`, `memory_write`, `delegate` and
  `change_propose`: skills, memory and council own those ids now. Remove `DelegateFn` and `AskUserFn` from deps.
  - `task_report` input = the agent-writable part of RunReport: `outcome` (a TaskOutcome, `delegate` with
    `subtasks: SubtaskSpec[]`, or `stuck`), summary, evidence, findings, plan, followUps. Tool evidence must
    reference a call id; check it with `ctx.lookupCall`, stamp `at`, downgrade unknown refs to kind "agent".
  - `ask_user` ends the turn: run status `paused`, report `{ outcome: "ask-user", question }`. In a chat run (no
    task) the question is the reply text.
- Approvals: call tools through `callWithApproval(gate, approvals, call, ctx)`. While waiting, set the run to
  `waiting-approval` (run.updated) and back to `running` after. Remove the `output.approvalId` workaround.
- Do not publish `run.tool.call/result` for gated calls (the gate does). Publish them only for CLI-native tool
  events from drivers, never for `mcp:teambot:*` (those already went through the gate).
- Do not call `ChangeLedger.markApplied` (the gate does). For `requiresChangeProposal` tools move
  `input[CHANGE_PROPOSAL_FIELD]` into `ToolCall.changeProposalId`.
- Tool search bridge: `tool_search`, `tool_describe`, `tool_call` (`ENGINE_BRIDGE_TOOLS`) use `ToolGate.search`;
  not registered in the gate; `tool_call` goes through `callWithApproval` like any call.
- CLI agents: `McpHub.issueRunAccess({ agent, runId, taskId, signal })`, pass `[access.http, access.stdio]` as
  `mcpServers`, `revoke()` at the end. Delete the `TEAMBOT_AGENT_ID/RUN_ID/TASK_ID` env and `x-teambot-*` headers.
  Volatile context (memory recall, task contract, date) goes in `DriverRunRequest.context`. Use `onSession` so a new
  session can be steered during its first turn.
- Spend: native model calls pass `choice: agent.model`, `agentId`, `runId`, `taskId` in GenerateRequest (the
  gateway books them). The engine books only CLI driver usage (`BudgetService.record`). Remove `recordModelUsage`.
  Do not publish `budget.limit` (BudgetService does).
- Model errors: branch on `modelErrorCode(err)`: `paused-for-model` -> report outcome `paused`, reason
  `paused-for-model`, `retryAt`; `budget-exceeded` -> `paused` with reason `budget-exceeded`; driver finish `limit`
  -> `paused` with reason `usage-limit`.
- Skills: `skills.assertRequiredLoaded(task.type, runId)` before a task run starts; `Run.skillsLoaded` from
  `skills.loadsForRun(runId)`; `skills.recordOutcome(runId, report.outcome | "stopped")` once per finished run.
- Memory: `contextFor(agent, query, { maxTokens, sessionId: task?.id ?? threadId })`; `captureFromTurn` after the
  run. Knowledge: `reflect(run, transcript)` after task runs (background, `settled()` waits for it).
- `recover()` on `EngineRuntime`: marks persisted `running`/`waiting-approval` runs `failed` with report
  `{ by: "engine", reason: "interrupted" }`. The composition root calls it once before anything starts.
- `now?: Clock` in `EngineDeps`.

## Finish in-package
- CLI `permission()`: count concurrent permission waits; back to `running` only when the last one is done.
- Timeouts on `driver.available()` and `issueRunAccess` (fail the run with a clear error).
- `dispose()`/`close()` stops active runs first, then unregisters the tools.
- Loop guard off-by-one ("same input" limit 6 should stop at the 6th repeat, as the README says).
- `requiredEvidence`: refuse a `task_report` that has fewer evidence items than requirements once, listing them; the
  semantic check stays in the orchestrator's verify step.
