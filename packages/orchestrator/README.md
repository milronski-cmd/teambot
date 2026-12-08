# @teambot/orchestrator

Chief of staff and specialists: turns assignments into tasks with exactly one owner, runs every task as a durable
job, delegates, verifies against "done when" + evidence, and reports. Also owns the agent registry (agent files),
goals with KPIs, and chat threads.

Implements from `contracts/src/services.ts`: `Orchestrator`, `GoalService`, `AgentRegistry`, `ThreadStore`.

## Factories

All factories take one deps object. Optional deps are optional.

### `createAgentRegistry(deps)` → `AgentRegistryImpl`
| dep | type | |
|---|---|---|
| `db` | `Db` | required |
| `events` | `EventBus` | `agent.updated` events; agent status is derived from `run.*` and `agent.status` events |
| `models` | `ModelGateway` | only for `draftAgent()` |
| `agentsDir` | `string` | default `TEAMBOT_HOME/agents` |
| `templatesDir` | `string` | default `templates/agents` at the repo root |
| `promptsDir` | `string` | default `prompts/orchestrator` at the repo root |
| `defaultModel` | `string` | model for templates/drafts without one; default `role:act` (see contract proposals) |

Agents are files `<slug>.agent.md`: YAML front matter = `AgentDefinition` fields, Markdown body = instructions. Files
are the source of truth: `sync()` (run on creation, and on change with `watch()`) loads them into the DB, fills in a
missing id/model/timestamps and writes them back, removes agents whose file is gone, and keeps the last good definition
when a file has a syntax error (with a `system` warning event). `upsert()` writes the file atomically, then the DB.
There is at most one chief of staff (setting a new one demotes the other).
Extras: `templates()`, `installTemplate(slug, overrides?)`, `ensureChiefOfStaff()`, `draftAgent(description)`
(model with a response schema; returns a definition to review, nothing saved), `removeTeam(id)`.

### `createThreadStore(deps)` → `ThreadStoreImpl`
`db` (required), `events` (`message.created`). Extra: `get(threadId)`.

### `createGoalService(deps)` → `GoalServiceImpl`
`db` (required), `scheduler` (review routine per active goal on its `reviewCron`), `registry` (chief of staff as the
routine's agent when a goal has no owner), `promptsDir`, `locale`. Readings update the KPI's `current` and set the
`baseline` on the first reading. Extras: `review(goalId)` (code-only: achieved / on-track / off-track / no-data, incl.
overdue milestones and 3 readings without improvement), `progress(goalId)`, `remove(id)`.

### `createOrchestrator(deps)` → `OrchestratorImpl`
| dep | type | |
|---|---|---|
| `db` | `Db` | required |
| `events` | `EventBus` | required |
| `registry` | `AgentRegistry` | required |
| `runtime` | `AgentRuntime` | required: every agent turn |
| `scheduler` | `Scheduler` | required: handler `task.run` on queue `tasks` |
| `models` | `ModelGateway` | cheap role: classification, output extraction, verification. Without it: code-only fallbacks |
| `threads` | `ThreadStore` | default: `createThreadStore` on the same db |
| `goals` | `GoalServiceImpl` | default: `createGoalService` on the same db/scheduler/registry |
| `memory` | `Pick<MemoryService, "contextFor">` | recall added to each turn's context |
| `notifier` | `Notifier` | otherwise a `notification` event is published |
| `budget` | `Pick<BudgetService, "allow">` | over budget → task paused + needs-you notification |
| `promptsDir`, `locale`, `limits` | | `limits`: maxTurns 8, maxSubtasks 8, maxDepth 3, maxDelegationRounds 2, chatHistory 20, staleMs 30 min, classifyRole/verifyRole `cheap` |

Extras beyond the contract: `start({ watchdogMs })` (call once on startup, before `Scheduler.start()`: re-enqueues
every unfinished, non-paused task and starts the watchdog), `stop()`, `recover()`, `sweep()`, `answer(taskId, text)`, `claim(taskId, resources)`,
`subtasks(taskId)`, `steps(taskId)` (structured output per step, for the task view), `state(taskId)`, `tools()`, and
`submit(assignment, from, { threadId?, parentTaskId?, understanding? })`.

`tools()` returns `{ descriptor, handler }` for the ToolGate: `task_create` (from a chat: one owner, `mayContact`
enforced, reports back in the chat thread), `task_status`, `resource_claim`.

## How a task runs
1. **understand** (in `submit`): cheap model with a response schema → title, type, doneWhen, requiredEvidence,
   workAlone, resources (= `Task.claims`). Assignment fields override it. Owner = `toAgentId` or the chief of staff.
2. The task is a durable job (`Scheduler.enqueue("tasks", "task.run", { taskId, gen })`). The handler is re-entrant:
   it reads task + private state from the DB and continues at `task.step`. `gen` is bumped on every enqueue,
   pause and cancel; a job with an older `gen` exits at once, so re-enqueueing on startup never runs a task twice.
3. **research/plan**: claims are acquired first (a resource held by another active task, not an ancestor → status
   `blocked`, wait on `claim:<key>`). Then one `AgentRuntime.run` with the task contract, role rules, output format,
   memory recall and feedback as `context`. The turn ends with a JSON block (`WorkOutput`); when it is missing, the cheap
   model extracts it. Outcomes: succeeded / nothing-needed / partially / needs-decision / delegate / ask-user / stuck / failed.
4. **delegate**: only the chief of staff, team leads (to their reports/team) and autonomy-3 agents; never when the
   assignment says to work alone, never for consult tasks, depth ≤ 3, ≤ 2 rounds. Every subtask has one owner who must
   be in `access.mayContact.agents` (and team access `direct` across teams); two subtasks may not claim the same
   resource. Refusals go back to the agent as feedback. Subtasks get `workAlone` unless their owner is a lead. The parent
   waits durably on `task:<id>:children`; each finished child signals it. Then the chief consolidates in one more turn.
5. **verify**: code checks (summary present, required evidence present) plus a cheap-model check against doneWhen and
   requiredEvidence. A failing result is sent back once with the gaps; failing again → outcome `partially` with
   the gaps in the summary. `nothing-needed` passes with a reason and data. A result without a structured outcome
   (no JSON and no model to extract it) is never taken as `succeeded`: it is sent back once, then reported `partially`.
6. **report**: `Task.result`, claims released, parent signalled; top-level tasks notify (needs-decision/failed →
   needs-you, partially → important-change, succeeded/nothing-needed → summary). Results of tasks created from a
   chat are posted in that thread.

**Stuck ladder** (run error, `stuck`/`failed` outcome, empty answer, repeated delegation): retry → other approach →
ask a colleague (consult subtask to the agent's lead or the chief) → ask the user (`waiting-user` + needs-you
notification; `answer()` continues, `resume()` continues without an answer) → failed. Agents that may not contact the
user fail honestly instead. `maxTurns` caps everything, except that a user's answer always gets one more turn.
`answer()` throws when the task is not waiting for an answer, so an answer is never dropped silently.

**Restart / idle chief (OMB #6422):** `start()` re-enqueues all unfinished tasks; the chief's own failed turn goes up
the ladder like any other; `sweep()` (every minute) wakes tasks whose wait is already satisfied (lost signal) and
re-enqueues tasks whose job started but has had no heartbeat for `staleMs` (a job still in the scheduler's queue is
left alone, so a busy queue does not push it further back). `resume()` never starts a second turn while one is in
progress. Approval-paused turns that have not ended keep waiting for their `run.finished` instead of starting a new
turn; a run that ended `paused` (budget, usage limit, no model) pauses the task with a needs-you notification.

**Goal reviews:** each active goal gets a routine (`taskType: "goal-review"`, instruction carries `[goal:<id>]`). A
goal-review task first runs `goals.review()` in code; on track / achieved / no data → `nothing-needed` without a model
turn. Only off-track goals get an agent turn, with the review data in context.

**Chat:** `chat()` creates or continues a thread, appends the user message, runs the agent with the last
`chatHistory` messages as context and appends the answer.

## Files outside the package
- `prompts/orchestrator/*.md`: every prompt, loaded at runtime (`{{var}}` placeholders).
- `templates/agents/*.agent.md`: chief-of-staff, seo, leads, content, agenda, inbox, research, finance, developer.
  Generic, `language: nl`, autonomy 1–2, specialists may contact only the chief of staff (no bot-to-bot fan-out).
- `i18n/{nl,en}.json` (in the package): user-facing notification and result texts.

## Reuse
No code was copied. Design ideas: OpenMausBot (Apache-2.0) chief-of-staff/board dispatcher (one owner, server hands
out work, results with evidence) and its known bugs #6422 (chief idle after restart or its own failure) and #6103
(handing work to unrelated bots); Hermes kanban (wait for all subtasks, claims). See `THIRD_PARTY_NOTICES.md`.

## Tests
`pnpm vitest run packages/orchestrator`: fakes for scheduler (park/signal semantics), runtime (streams `run.text`)
and models; `Db.memory()` and a temp agents folder. Covered: agent files and templates, registry sync, draftAgent,
threads, goals and review, submit/classify, nothing-needed, delegation (one owner, mayContact, work alone, claim
conflicts), verify with one rework and honest `partially`, the full stuck ladder incl. user answer, claims blocking,
restart recovery (single task and parent waiting on subtasks), lost-signal sweep, cancel/pause/resume, approval wait,
budget pause, goal review without model turn, chat history, agent tools.

## Nog niet gedaan
- Geen live-test tegen een echt engine-/schedulerpakket; alleen tegen fakes met de aangenomen semantiek
  (`ctl.wait(on)` gooit en parkeert de job, `signal(on)` hervat hem, handler draait opnieuw vanaf het begin).
- Antwoord van de gebruiker op een vraag komt via `answer(taskId, text)`; een gewoon chatbericht in de thread wordt nog
  niet automatisch als antwoord op een wachtende taak herkend.
- Teams: opslag en toegangsregels (`otherTeams`, lead) werken; team-geheugen, teammappen en teambudget niet.
- Geen "idee­ënlijst"/initiatief (niveau 3 zelf werk starten), geen dagelijkse/wekelijkse samenvatting (hoort bij
  gateway/notifier), geen detectie van rondjes draaien buiten herhaalde delegaties/vragen.
- Taakbudget: alleen `usdPerTask` en `BudgetService.allow`; geen verdeling van budget over subtaken.
- Agentstatus leeft in het geheugen (niet persistent) en `spentTodayUsd` wordt niet bijgewerkt.
- Geen versiegeschiedenis van agentbestanden en geen "specialist stelt nieuwe collega voor"-flow (alleen `draftAgent`).
- Claims verlopen niet op tijd; ze worden vrijgegeven als de taak eindigt (of als de houder niet meer actief is).

## Contract proposals
See the final report of this work package; local stand-ins are marked `// CONTRACT-PROPOSAL:` in the code.
