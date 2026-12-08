# @teambot/engine

The agent runtime (`AgentRuntime` in `contracts/src/services.ts`). It runs one agent turn loop:
model ⇄ tools, every tool call through the `ToolGate`, until the model stops. It also runs agents that
live in an external CLI (Claude Code, Codex, any ACP agent) through an `ExternalAgentDriver`.

```ts
import { createAgentRuntime } from "@teambot/engine";

const runtime = createAgentRuntime({ bus, db, models, tools, skills, memory, knowledge, budget, changes, approvals,
  threads, drivers, mcp, delegate: (req) => orchestrator.delegate(req), askUser });
const run = await runtime.run({ agent, input: "Check the home page", task });
// run.status, run.usage, run.skillsLoaded, run.report (outcome, summary, evidence)
```

## What a run does
1. Creates a `Run` (DocTable `runs`), emits `run.started`.
2. Builds the system prompt from `prompts/engine/*.md` (read on every run, so edits apply at once):
   engine rules → autonomy level → agent instructions → task contract → **required skills** →
   skill menu (fixed + suggested) → memory recall (`MemoryService.contextFor`, wrapped as information,
   not instructions) → caller context. Thread history comes from the `ThreadStore` when wired.
3. **Required skills are loaded by the engine** (`SkillService.offer(...).required` → `load`) before the
   first model call, then `assertRequiredLoaded(taskType, runId)` must pass; otherwise the run fails with
   `Task type "<type>" requires skills that are not loaded: …` and no model is called. Loads are recorded
   in `Run.skillsLoaded` and as `run.skill.loaded` events (from the trace, not self-reported).
4. Picks the execution: `cli:`/`acp:` model → driver (if installed and available), otherwise the native
   loop with the first API model; `model.fallback` is tried in order (CLI unavailable, provider error),
   unless `pauseInsteadOfWeakerFallback` (then the run pauses).
5. Native loop, per step: drain steers → max-steps check → `BudgetService.allow` and the task's
   `usdPerTask` (pause, never continue silently) → `ModelGateway.stream` with the tools from
   `ToolGate.toolsFor(agent)` → `run.text` / `run.reasoning` / `run.usage` events → tool calls one by one
   through `ToolGate.call` (`run.tool.call` / `run.tool.result`) → loop.
6. Ends with `run.finished`; then (background by default) `MemoryService.captureFromTurn`,
   `KnowledgeService.reflect` (only for task runs or runs that used tools) and the skill outcome.

### Enforced in code
- **Loop detection:** the same tool + same input with the same result 3× (warning note at 2×), or the
  same tool + same input 6× whatever the result → stop, status `stopped`, report `needs-decision`
  (`reason: "loop-detected"`). Polling that makes progress (different results) is not a loop.
- **Max steps** (40 model calls) → stop, report `needs-decision` (`reason: "max-steps"`).
- **task_report:** `nothing-needed` requires evidence; `succeeded`/`partially` require evidence when the
  task lists `requiredEvidence`. A task run that stops without a report gets one nudge. A successful
  report ends the run without another model call.
- **skill_feedback** only for skills loaded in this run.
- **Run-ending tools end the step:** calls after `task_report` or an unanswered `ask_user` in the same
  step (or `tool_call` batch) are skipped, so nothing is done while the user is being asked.
- **Core tools act only on the caller's own run:** a call naming a run of another agent is refused.
- **delegate / ask_user** check `access.mayContact`; an agent cannot delegate to itself.
- **Change proposals:** tools with `requiresChangeProposal` get a required `changeProposalId` parameter;
  the engine moves it onto `ToolCall.changeProposalId` and calls `ChangeLedger.markApplied` after a
  successful call.
- **Approvals:** a `pending-approval` gate result with `output.approvalId` sets the run to
  `waiting-approval`, waits on `ApprovalService.waitFor`, and retries the call once approved.
- Tool outputs above 40 000 characters are truncated (for the model, in events and in the stored transcript,
  also for CLI agents).

### Tools the engine registers in the ToolGate
`skill_load`, `skill_feedback` (with SkillService), `memory_search`, `memory_write` (with MemoryService),
`task_report`, `ask_user` (always), `delegate` (with `deps.delegate`), `change_propose` (with ChangeLedger).
They only touch TeamBot itself, so they are registered as `action: "read"` without capabilities; the gate
still checks and audits each call. Agents need them in `access.tools` (or `"*"`) to see them.
Descriptions and parameter texts live in `prompts/engine/tools.md`.

### Deferred tools (tool search)
Tools the gate marks `deferred` are not offered directly. Instead the model gets `tool_search`
(BM25 over id + source + description + parameter names, with a listing of the deferred tools in its
description), `tool_describe` (full schemas) and `tool_call` (batch of ≤10). Real calls behind
`tool_call` go through the ToolGate like any other call and are restricted to the agent's own tools.

### External CLIs
`agent.model.primary` = `cli:…`/`acp:…` → the driver with that id. The driver gets the same system
prompt, a working folder (`<TEAMBOT_HOME>/agents/<slug>/work` or `deps.workdirFor`), and TeamBot's MCP
server from `McpHub.serveTeamBotTools`: stdio with env `TEAMBOT_AGENT_ID`, `TEAMBOT_RUN_ID`,
`TEAMBOT_TASK_ID` (or HTTP with `x-teambot-*` headers) so the MCP server can attribute calls to the run.
`DriverEvent`s map to `run.*` events. `onPermission`: TeamBot MCP tools → allowed (the gate checks them);
the CLI's own tools are classified read / write / system-change (unknown = system-change) and decided by
`agent.access.policy` (`ask` → `ApprovalService`; without it: denied; autonomy 0: only reads). The CLI
session id is kept per agent + thread + driver and resumed. Steers use `driver.steer` when possible,
otherwise they become a follow-up turn on the same session. Usage events are recorded in the BudgetService.

## Deps
| dep | required | used for |
|---|---|---|
| `bus: EventBus` | yes | `run.*`, `budget.limit`, `system` events |
| `db: Db` | yes | DocTable `runs`; tables `engine_run_state` (report, transcript), `engine_cli_sessions` |
| `models: ModelGateway` | yes | native loop (`stream`) |
| `tools: ToolGate` | yes | `toolsFor`, `call`; core tools are registered here |
| `skills: SkillService` | no | offer/load/assertRequiredLoaded, skill tools; optional `recordOutcome` |
| `memory: MemoryService` | no | recall in the prompt, memory tools, `captureFromTurn` after runs |
| `knowledge: KnowledgeService` | no | `reflect` after task runs / runs with tool use |
| `budget: BudgetService` | no | `allow` before each model call; records CLI usage |
| `changes: ChangeLedger` | no | `change_propose`, `markApplied` |
| `approvals: ApprovalService` | no | pending gate approvals, CLI permission requests |
| `threads: ThreadStore` | no | thread history (last 20 messages) |
| `drivers: ExternalAgentDriver[]` | no | `cli:`/`acp:` agents |
| `mcp: McpHub` | no | `serveTeamBotTools` for CLI agents |
| `delegate: (req) => Promise<{taskId,status,result?}>` | no | `delegate` tool (orchestrator, injected to avoid a cycle) |
| `askUser: (req) => Promise<string \| undefined>` | no | `ask_user` answers; without it the run pauses with the question |
| `promptsDir`, `workdirFor`, `limits`, `recordModelUsage` | no | overrides (see `src/types.ts`) |

Model usage of native runs is **not** recorded by the engine by default: `GenerateRequest` carries
`agentId`/`runId` so the gateway does the accounting (set `recordModelUsage: true` otherwise).

Extra runtime methods beyond the contract: `start(req)` (returns the run id at once), `get(runId)`
(run + report), `list(filter)`, `transcript(runId)`, `active()`, `settled()`, `dispose()`.
`run()` accepts an optional `runId`.

## Reused code
- `src/tool-search.ts`: BM25 catalog search ported from Hermes Agent `tools/tool_search_catalog.py`
  (MIT). The bridge design (`tool_search` / `tool_describe` / `tool_call`) follows Hermes
  `tools/deferral.py`. See `THIRD_PARTY_NOTICES.md`.
- Ideas (no code): OpenMausBot loop guard and steer, old TeamBot loop guard (we stop on identical
  call + identical result, not on any repetition, to avoid its false stops).

## Nog niet gedaan
- Parallel tool calls: calls in one step run one after another.
- Context compaction for very long runs (only output truncation and a step limit today).
- Resuming a paused run (budget, approval, ask_user) from its saved transcript: the orchestrator starts
  a new run; the transcript is stored (`transcript(runId)`) but there is no `resume(runId)` yet.
- Usage-window checks for subscription CLIs (`driver.usageWindows`) before starting a turn.
- `plan` DriverEvents are not shown (there is no run event for them).
- Dutch/English stemming in tool search is a small suffix stripper, not a full stemmer.
- Evals in `evals/engine/` (skill use, loop, doing-nothing scenarios against a real model).
