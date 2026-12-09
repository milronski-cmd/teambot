# @teambot/engine

The agent runtime (`AgentRuntime` in `contracts/src/services.ts`, contracts v2). It runs one agent turn loop:
model ⇄ tools, every tool call through the `ToolGate`, until the model stops. It also runs agents that live in an
external CLI (Claude Code, Codex, any ACP agent) through an `ExternalAgentDriver`.

```ts
import { createAgentRuntime } from "@teambot/engine";

const runtime = createAgentRuntime({ bus, db, models, tools, skills, memory, knowledge, budget, approvals, threads,
  drivers, mcp });
runtime.recover(); // once at start-up, before anything runs
const { run, done } = runtime.start({ agent, input: "Check the home page", task });
const finished = await done; // = await runtime.run(req)
// finished.status, .output, .usage, .skillsLoaded, .report (RunReport: outcome, summary, evidence, reason, ...)
```

## What a run does
1. `start()` stores the `Run` (status `running`), publishes `run.started` and returns `{ run, done }`. `done`
   resolves after `run.finished`.
2. Builds the prompt from `prompts/engine/*.md` (read on every run, so edits apply at once). Stable part (cacheable,
   the CLI's system prompt): engine rules + autonomy level + agent instructions. Per-run part (`DriverRunRequest.context`
   for CLIs): date, task contract, **required skills**, skill menu (fixed + suggested), memory recall
   (`MemoryService.contextFor(agent, input, { maxTokens, sessionId: task?.id ?? threadId })`, wrapped as information,
   not instructions), caller context. Chat history comes from the `ThreadStore` (last 20 messages).
3. **Required skills are loaded by the engine** (`SkillService.offer(...).required` → `load(id, runId, agentId)`)
   before the first model call; for task runs `assertRequiredLoaded(taskType, runId)` must pass, otherwise the run
   fails and no model is called. `Run.skillsLoaded` comes from `SkillService.loadsForRun(runId)` (refreshed after
   every step), so loads through the skill package's own `skill_load` tool show up too.
4. Picks the execution: a `cli:`/`acp:` model (also a `role:` ref that `ModelGateway.resolve` maps to one) → its
   driver when installed, available (`available()` within 10 s) and not out of its subscription window
   (`usageWindows()`); otherwise the next entry in `model.fallback`, or a pause when `pauseInsteadOfWeakerFallback`
   (`paused-for-model`) or the window is used up (`usage-limit`, `retryAt` = reset time). Native runs hand the whole
   remaining `ModelChoice` to the gateway (`GenerateRequest.choice`), which does fallbacks and books the spend.
5. Native loop, per step: drain steers → max-steps check → `BudgetService.allow` and the task's `usdPerTask` →
   compaction when the conversation is larger than `maxContextChars` → `ModelGateway.stream` → `run.text` /
   `run.reasoning` / `run.usage` events → tool calls through `callWithApproval` (consecutive read-only calls at the
   same time, up to 4; everything else one after another) → `run.updated` with usage, model and skills → loop.
6. Ends with `run.output` (final assistant text, 20k cap), `run.finished`; then (background by default, `settled()`
   waits) `SkillService.recordOutcome(runId, report.outcome | "stopped")`, `MemoryService.captureFromTurn` and, for
   task runs, `KnowledgeService.reflect(run, transcript)`.

A task run continues where the previous run on the same task stopped when that run paused (e.g. `ask_user`) or
delegated: its transcript comes before the new input (CLIs resume the same session instead).

### Enforced in code
- **Loop detection:** the same tool + same input with the same result 3× (warning note at 2×), or the same tool +
  same input 6× whatever the result → status `stopped`, report `stuck` with `reason: "loop-detected"`. Polling that
  makes progress (different results) is not a loop. Also for CLI agents (the turn is aborted).
- **Max steps** (40 model calls) → `stopped`, report `stuck` / `max-steps`.
- **Model errors** (`modelErrorCode`): `paused-for-model` → `paused` with `retryAt`; `budget-exceeded` (gateway or
  `BudgetService.allow` / `usdPerTask` before the call) → `paused` / `budget-exceeded`; driver finish `limit` →
  `paused` / `usage-limit`; anything else → `failed` (task runs still get an engine report `stuck`).
- **task_report:** `nothing-needed` requires evidence; a report with fewer evidence items than the task's
  `requiredEvidence` is refused once, listing what is required. Evidence with a call id as source becomes tool
  evidence stamped with the call's time (`ToolContext.lookupCall`); unknown tool refs are downgraded to `agent`.
  `delegate` needs `subtasks` (`SubtaskSpec[]`), checks `access.mayContact.agents` and refuses self-delegation. A task
  run that stops without a report gets one nudge, then an engine report `stuck` / `no-report`.
- **ask_user** ends the turn: status `paused`, report `ask-user` with the question (in a chat run the question,
  with its options, is the reply). Checks `access.mayContact.user`.
- **Run-ending tools end the step:** calls after `task_report`/`ask_user` in the same step (or `tool_call` batch)
  are skipped.
- **Engine tools act only on the caller's own active run.**
- **Change proposals:** tools with `requiresChangeProposal` get a required `changeProposalId` parameter
  (`CHANGE_PROPOSAL_FIELD`); the engine moves it onto `ToolCall.changeProposalId` (the gate checks and marks it).
- **Approvals:** `callWithApproval`; while waiting the run is `waiting-approval` (`run.updated`), then `running`
  again. `approval.requested`/`approval.resolved` events for the run (e.g. a gated call over MCP) do the same.
  Concurrent CLI permission waits are counted; the run is `running` again when the last one is decided.
- **Context compaction:** when the messages for the model exceed 400 000 characters, older tool outputs are elided
  first (the last 3 are kept), then long old texts are shortened, then the oldest turns are dropped (tool call/result
  pairs stay together, the input stays). The stored transcript is never compacted.
- Tool outputs above 40 000 characters are truncated (for the model and in the stored transcript, also for CLIs).

### Tools the engine registers in the ToolGate
Only `task_report` and `ask_user` (`PLATFORM_TOOLS`: owner engine, action `internal`, base tools every agent sees).
Descriptions and parameter texts live in `prompts/engine/tools.md`. `close()` unregisters them.

### Deferred tools (tool search bridge)
Tools the gate marks `deferred` are not offered directly. The model gets `tool_search` (`ToolGate.search`, limited
to the agent's own tools, with a listing of the deferred tools in its description), `tool_describe` (full schemas)
and `tool_call` (batch of ≤ 10, each through `callWithApproval`, results carry the call id for evidence). These
`ENGINE_BRIDGE_TOOLS` are not registered in the gate.

### Events
The engine publishes `run.started`, `run.text`, `run.reasoning`, `run.usage`, `run.updated` (after every step and
status change), `run.finished` and `system` notes. It does not publish `run.tool.*` for gated calls (the gate does),
only for a CLI's own tools (never for `mcp:teambot:*`), not `run.skill.loaded` (skills does) and not `budget.limit`
(BudgetService does).

### External CLIs
`agent.model.primary` = `cli:…`/`acp:…` (or a `role:` ref resolving to one) → the driver with that id. The driver
gets the stable prompt as `system`, the per-run parts as `context` (first turn of a run only), a working folder
(`<TEAMBOT_HOME>/agents/<slug>/work` or `deps.workdirFor`) and TeamBot's MCP server from
`McpHub.issueRunAccess({ agent, runId, taskId, signal })` (`[access.http, access.stdio]`, revoked at the end; fails
the run clearly when it does not come within 15 s). `onPermission`: `mcp:teambot:*` tools are allowed (the gate
checks them); the CLI's own tools are classified read / write / system-change (unknown = system-change) and decided
by `agent.access.policy` over `DEFAULT_POLICY` (`ask` → `ApprovalService`, without it denied; autonomy 0 only reads,
autonomy 1 asks for everything else; tool names count without case, `-` or `_`, so `web-search` is a read). The
approval card says what the call will do in Settings.locale (`src/approval-text.ts`: "Sam wil de opdracht “npm test”
uitvoeren op je pc"), with the CLI's own description as the explanation. The CLI session id is kept per agent + thread (or task) + driver and resumed;
`onSession` lets a new session be steered during its first turn. Steers use `driver.steer` when possible, otherwise
a follow-up turn on the same session. CLI usage is booked through `BudgetService.record`.

## Deps
| dep | required | used for |
|---|---|---|
| `bus: EventBus` | yes | `run.*` and `system` events; follows `approval.*` events of its runs |
| `db: Db` | yes | table `runs` (Run JSON + indexed agent, task, status, start columns), `engine_run_state` (transcripts), `engine_cli_sessions` |
| `models: ModelGateway` | yes | native loop (`stream`), `resolve` for `role:` refs |
| `tools: ToolGate` | yes | `toolsFor`, `search`, `call`; the engine tools are registered here |
| `skills: SkillService` | no | offer/load/assertRequiredLoaded, `loadsForRun`, `recordOutcome` |
| `memory: MemoryService` | no | recall in the prompt, `captureFromTurn` after runs |
| `knowledge: KnowledgeService` | no | `reflect` after task runs |
| `budget: BudgetService` | no | `allow` before each model call; records CLI usage |
| `approvals: ApprovalService` | no | `callWithApproval`, CLI permission requests |
| `threads: ThreadStore` | no | chat history |
| `drivers: ExternalAgentDriver[]` | no | `cli:`/`acp:` agents |
| `mcp: McpHub` | no | `issueRunAccess` for CLI agents |
| `locale: () => Locale` | no | Settings.locale: the language of approval cards for a CLI's own tools (default `nl`) |
| `promptsDir`, `workdirFor`, `limits`, `now` | no | overrides (see `src/types.ts`, `DEFAULT_LIMITS`) |

`EngineRuntime` adds to the contract: `get(runId)`, `list({ agentId, taskId, status, limit })` (newest first, from
indexed columns, default 200), `transcript(runId)`, `active()`, `settled()`, `recover()` (marks persisted
`running`/`waiting-approval` runs `failed` with an engine report `stuck` / `interrupted`; call it once before
anything starts) and `close()` (stops active runs, waits for them, unregisters the engine tools).

## Reused code
- `src/tools.ts`: the `tool_search` / `tool_describe` / `tool_call` bridge follows Hermes Agent `tools/deferral.py`
  (MIT). See `THIRD_PARTY_NOTICES.md`. Search itself is `ToolGate.search` now (the BM25 port that used to live here
  is in git history, `src/tool-search.ts`, for the security package to adopt).
- Ideas (no code): OpenMausBot loop guard and steer, old TeamBot loop guard (we stop on identical call + identical
  result, not on any repetition, to avoid its false stops).

## Nog niet gedaan
- `plan` DriverEvents are dropped: there is no run event for them (needs a contracts event, e.g. `run.plan`).
- Evals in `evals/engine/` (skill use, loop, doing-nothing scenarios against a real model) belong to the evals
  package and need a model.
- Tool evidence from a CLI's own tools (`Read`, `Bash`, ...) is not gated, so `lookupCall` cannot find those call ids
  and such evidence is downgraded to `agent`. Calls over TeamBot's MCP server can be referenced only if the MCP hub
  returns the gate's call id to the CLI (mcp package).
- `ToolGate.search` quality is the security package's: the engine only filters its results to the agent's tools.
- Integration with the real packages (gate, gateway, skills, mcp hub, drivers) is only covered by fakes here; the
  composition root (server) must call `recover()` at start-up and `close()` at shutdown.
