# @teambot/orchestrator

Chief of staff and specialists: turns assignments into tasks with exactly one owner, runs every task as a durable
job, delegates, verifies against "done when" + evidence, and reports. Also owns the agent registry (agent files),
goals with KPIs, and chat threads.

Implements from `contracts/src/services.ts` (contracts v2): `Orchestrator`, `GoalService`, `AgentRegistry`,
`ThreadStore`, and the platform tools `task_create`, `task_status`, `resource_claim`, `kpi_record`.

## Factories

All factories take one deps object and `now?: Clock`. Errors a caller can act on are `ServiceError(code, status)`.

### `createAgentRegistry(deps)` → `AgentRegistryImpl`
| dep | type | |
|---|---|---|
| `db` | `Db` | required |
| `events` | `EventBus` | `agent.updated`, `agent.removed` |
| `models` | `ModelGateway` | only for `draftAgent()` (503 without it) |
| `agentsDir` | `string` | default `TEAMBOT_HOME/agents` |
| `locale` | `() => Locale` | Settings.locale for its `system` warnings and the status detail of a switched-off agent; default `nl` |
| `templatesDir` | `string` | default `templates/agents` at the repo root |
| `promptsDir` | `string` | default `prompts/orchestrator` at the repo root |
| `defaultModel` | `string` | model for templates/drafts without one; default `role:act` |
| `runtime`, `tasks`, `budget` | `AgentStatusSources` | what `status()` is computed from; may be filled later with `useStatusSources()` |

Agents are files `<slug>.agent.md`: YAML front matter = `AgentDefinition` fields, Markdown body = instructions. Files
are the source of truth: `sync()` (run on creation, and on change with `watch()`) loads them into the DB, fills in a
missing id/model/timestamps and writes them back, removes agents whose file is gone, and keeps the last good definition
when a file has a syntax error (with a `system` warning event). `upsert()` writes the file atomically, then the DB.
There is at most one chief of staff (setting a new one demotes the other).

- `templates()`, `installTemplate(slug, overrides?)` (400 for a slug with path characters, 404 unknown, 409 slug taken),
  `ensureChiefOfStaff()`.
- `draftAgent(description)`: model with a response schema; returns a definition to review, nothing saved. Autonomy is
  capped at 2 (also when the model proposes 3); policy `read`/`internal` always, every other kind `ask`.
- `status(id)`: computed on every call from durable state, never kept in memory: disabled → `paused`; a run or task
  waiting for approval → `waiting-approval`; a running run or task → `working`; `budget.allow()` false →
  `over-budget`; a task waiting for the person → `waiting-user`; a paused task → `paused`; last run failed (not
  interrupted by a restart) → `error`; else `idle`. `spentTodayUsd = budget.spent({ agentId, period: "day" })`.
- `history(idOrSlug)` / `restore(idOrSlug, version)`: every save, file edit, removal and restore is kept as a version
  (50 per agent, also after removal), so a bad edit or a removed agent can be brought back.
- `removeTeam(id)`, `sync()`, `watch()`.

### `createThreadStore(deps)` → `ThreadStore`
`db` (required), `events` (`message.created` on every append; the gateway forwards agent messages), `now`.
`append` to an unknown thread throws 404.

### `createGoalService(deps)` → `GoalServiceImpl`
`db` (required), `events` (`goal.updated` on upsert and reading), `scheduler` (one routine per active goal:
trigger `{ kind: "goal-check", goalId }`, `taskType: "goal-review"`, `quietWhenNothing`), `registry` (chief of staff
as the routine's agent when a goal has no owner), `promptsDir`, `locale`, `now`. Readings update the KPI's `current`
and set its `baseline` on the first reading; an unknown goal or KPI is 404. `remove(id)` deletes the goal, its
readings and its review routine. Extras: `review(goalId)` (code-only: achieved / on-track / off-track / no-data, incl.
overdue milestones and 3 readings without improvement), `progress(goalId)`, `noteReview(goalId, status)` (no-data
streak; `noticeDue` once, at the 2nd review in a row without data).

### `createOrchestrator(deps)` → `OrchestratorImpl`
| dep | type | |
|---|---|---|
| `db`, `events`, `registry`, `runtime`, `scheduler` | | required. Handler `task.run` on queue `tasks` |
| `models` | `ModelGateway` | cheap role: classification and verification. Without it: code-only fallbacks |
| `threads` | `ThreadStore` | default: `createThreadStore` on the same db |
| `goals` | `GoalServiceImpl` | default: `createGoalService` on the same db/scheduler/registry |
| `memory` | `Pick<MemoryService, "contextFor">` | only for classifying a new assignment (turn recall is the engine's) |
| `notifier` | `Pick<Notifier, "notify">` | without it nobody is notified (only the Notifier publishes `notification`) |
| `budget` | `Pick<BudgetService, "allow" \| "spent">` | over budget → task paused + needs-you; `spent` for agent status |
| `changes` | `Pick<ChangeLedger, "list">` | verification sees the changes a task made (status, critic, applied and measure dates, rollback plan) |
| `promptsDir`, `locale`, `limits`, `now` | | see `OrchestratorLimits` |

`limits`: maxTurns 8, maxSubtasks 8, maxDepth 3, maxDelegationRounds 2, **chatHistory 0** (the engine loads thread
history itself; set it only for a runtime that does not), staleMs 30 min, heartbeatMs 20 s, answerTurnWaitMs 30 s,
maxFollowUpDepth 3, maxFollowUps 3, maxRestarts 5, classifyRole/verifyRole `cheap`.

Contract methods: `submit`, `getTask`, `listTasks({ agentId, status, goalId })`, `cancel`, `pause`, `resume`,
`answer(taskId, text)` (409 when the task is not `waiting-user`), `steps(taskId)` (`TaskStepRecord` with `runId`),
`chat({ text, agentId?, threadId?, channel?, attachments? })`, `goals`.
Extras: `start({ watchdogMs })`, `stop()`, `recover()`, `sweep()`, `claim(taskId, resources)`, `subtasks(taskId)`,
`state(taskId)`, `tools()`, `submit(assignment, from, { understanding? })`.

### Wiring notes (composition root)
- Create the registry first; `createOrchestrator` calls `registry.useStatusSources({ runtime, tasks, budget })` for
  the sources that were not passed, so `registry.status()` works without forwarding objects.
- Pass `limits: { chatHistory: 0 }` (the default) with the engine.
- Register `orchestrator.tools()` in the ToolGate. `task_create` is not a base tool: only agents whose
  `access.tools` lists it (the chief of staff template; specialist templates use `["*", "!task_create"]`) see it.
- Call `orchestrator.start()` before `scheduler.start()`: it re-enqueues unfinished tasks with a new generation, so a
  job from before the restart that runs first exits instead of starting a second turn.
- The orchestrator publishes `task.*`, `goal.updated` and `agent.status`; it never publishes `notification`.
- Thread cards it posts: `task-result` `{ taskId, outcome }`, `task-question` `{ taskId, options }`, and
  `attachments` `{ files }` on a user message with files (unknown card types render as key/value).

## How a task runs
1. **understand** (in `submit`): cheap model with a response schema and the user's memory recall → title, type,
   doneWhen, requiredEvidence, workAlone, resources (= `Task.claims`). Without a model, "do it yourself / without
   colleagues" is recognised by an nl/en pattern (`understand.workAlonePattern`). Assignment fields win. Goal-review
   tasks are understood in code (no model call). Owner = `toAgentId` or the chief of staff. The known task types are
   listed in the prompt, not as a schema enum, so an unknown type becomes `general` and the rest of the answer stays.
   Conditions are for this task only (`forTask()`): tool call and run ids (`tcl_…`, `run_…`) are cut out, and a check
   after the task ends ("CTR na 4 weken", nl/en `understand.laterPattern`, or the model's `later`) moves to
   `Understanding.later`, shown to the agent as "measured later"; the change ledger measures applied changes. The
   chief's `task_create` doneWhen are proposals the classifier rewrites, not given conditions.
2. The task is a durable job (`enqueue("tasks", "task.run", { taskId, gen }, { agentId, runAt })`). The handler is
   re-entrant: it reads task + private state from the DB and continues at `task.step`. `gen` is bumped on every
   enqueue, pause and cancel; a job with an older `gen` exits at once. Pause and cancel also `scheduler.cancel()` the
   job. Waits are durable (`ctl.wait`): `task:<id>` (a subtask or consult ended), `timer:<iso>` (paused until),
   `orch:answer:<taskId>:<n>` and `orch:claim:<resource>` (private keys; `task:` is reserved for task ids).
3. **turn**: claims are acquired first (a resource held by another active task, not an ancestor → `blocked`, wait for
   its release). Budget check: `budget.allow(owner)` and `Budget.usdPerTask` against the spend of the task and all
   its subtasks (`Task.usage`, summed over runs) → `paused` with a needs-you notice. Then `runtime.start()` with the
   task contract, role rules, `turn-report` rules and feedback as `context`; `await done` with a heartbeat.
4. **Run.report** decides the next step:
   - a `TaskOutcome` → verify;
   - `delegate` → the subtasks are checked (only the chief of staff, team leads to their reports/team and autonomy-3
     agents; never when the assignment says to work alone, never for consult tasks, depth ≤ 3, ≤ 2 rounds; every
     owner in `access.mayContact.agents` and team access `direct` across teams; no two subtasks claiming one
     resource; refusals go back as feedback). The remaining task budget is split over the subtasks and the parent's
     next turn. Children are created one per transaction together with the parent's record of them, the ids are
     `ctl.checkpoint`ed, and the parent waits on `task:<id>` of each child in turn, then consolidates in one more turn;
   - `ask-user` → `waiting-user`, claims released, question (+ options) posted in `task.threadId` and a needs-you
     notice; the answer comes from `answer()` or from any chat message in that thread;
   - `stuck` → next rung of the stuck ladder;
   - `paused` (engine: budget, usage limit, no model) → `paused`, claims released; with `retryAt` the job waits on
     `timer:<retryAt>` and continues by itself (low-priority notice), without it a needs-you notice.
   Run endings without a report: `failed` + reason `interrupted` (restart) re-runs the turn; other failures climb the
   ladder; `stopped` by the person pauses the task quietly; `succeeded` without a report (or engine `no-report`) is
   treated as unstructured: sent back once, then `partially`.
5. **verify**: summary present; for `succeeded`/`partially` each required evidence item needs its own evidence entry
   from a checkable source (tool, web, api, document, user, import; the agent's own claims do not count), matched by
   word stems in code, or judged by the cheap model when one is configured (against doneWhen and requiredEvidence).
   The model also gets what TeamBot itself recorded for the task, when there is any: its changes in the ledger
   (`changes`) and the approvals decided in its runs (from `approval.resolved` events). An approved change and its
   `measureAt` count as facts, so the agent is not sent back for a decision the person made or a later measurement.
   Sent back once with the gaps; failing again → `partially` with the gaps in the summary. `failed` and
   `needs-decision` are not second-guessed.
6. **report**: `Task.result`, claims released, `task:<id>` signalled. Top-level tasks post the result in their thread
   and notify (needs-decision/failed → needs-you, partially → important-change, succeeded/nothing-needed → summary);
   routine tasks do not notify (the automation reports routine results, quiet when nothing happened). Follow-ups with a
   future `at` (done, non-routine tasks, at most 3, at most 3 generations) become check tasks for the same agent that
   start at that time (`Task.startAt`, shown as the planned date). A follow-up within 3 days of the `measureAt` of a
   change the task (or a subtask) carried out is skipped (step `follow-up` with `skipped: "measured-by-ledger"`): the
   change ledger measures that change itself, so it is not measured twice.

**Stuck ladder:** retry → other approach → ask a colleague (consult subtask to the agent's lead or the chief) → ask
the user → failed. Agents that may not contact the user fail honestly instead. `maxTurns` caps everything, except that
a user's answer always gets one more turn. A repeated delegation or question counts as stuck; loops inside a run are
the engine's (`stopped` with outcome `stuck`).

**Approvals:** `approval.requested` / `approval.resolved` events that carry a taskId switch the task between `running`
and `waiting-approval`; the run itself waits for the decision inside `done`. The Notifier alerts for approvals.

**Pause / resume:** `pause()` stops the run, cancels the job, pauses the subtasks and releases claims; a task that was
waiting for the person keeps its question and goes back to `waiting-user` on `resume()`. A person's pause overrides a
timed system pause. Claims are taken again before the next turn.

**Restart / watchdog (OMB #6422):** `start()` re-enqueues all unfinished tasks (paused ones only when they wait for a
time); `sweep()` (every minute) signals waits that are already satisfied (lost signal), replaces lost jobs (after
`maxRestarts` the task fails honestly) and re-enqueues tasks whose turn started but has had no heartbeat for `staleMs`
(a job still in the scheduler's queue is left alone). `resume()` never starts a second turn while one is in progress.

**Goal reviews:** a goal-review task runs `goals.review()` in code first; on track / achieved / no data →
`nothing-needed` without a model call or turn. After 2 reviews in a row without data the person gets one needs-you
notice that the goal has no measurements; then it stays quiet until data arrives. Only off-track goals get an agent
turn, with the review data in context.

**Chat:** `chat()` returns `{ run, threadId }` at once (`runtime.start`); the reply (or a localized system message when
the run failed, paused or stopped) is appended when `done` resolves. A message in a thread whose task waits for the
person is that task's answer; the returned run is the turn it starts. Attachments become a card on the user message
and a context block.

**Agent tools** (`tools()`): `task_create` (chat only; one owner; `mayContact` + team access enforced; reports back in
the calling run's thread), `task_status` (own, created, descendant or chief), `resource_claim`, `kpi_record` (goal
owner, chief, same team, or a task for that goal; a `callId` that `ctx.lookupCall` confirms as a successful call makes
the reading tool evidence dated at the call, anything else is stored as the agent's own claim).

## Files outside the package
- `prompts/orchestrator/*.md`: every prompt, loaded at runtime (`{{var}}` placeholders). A prompt whose text becomes a
  task's goal (`follow-up`, `ladder-consult`) is rendered in Settings.locale: `<name>.nl.md` when there is one.
- `templates/agents/*.agent.md`: chief-of-staff, seo, leads, content, agenda, inbox, research, finance, developer.
  Generic, `language: nl`, autonomy 1–2, specialists may contact only the chief of staff and do not get `task_create`.
  MCP servers are not pre-granted per agent beyond `"*"`; narrow `access.tools` per agent in the dashboard.
- `i18n/{nl,en}.json` (in the package): user-facing notification, result and chat texts.

## Reuse
No code was copied. Design ideas: OpenMausBot (Apache-2.0) chief-of-staff/board dispatcher (one owner, server hands
out work, results with evidence) and its known bugs #6422 (chief idle after restart or its own failure) and #6103
(handing work to unrelated bots); Hermes kanban (wait for subtasks, claims). See `THIRD_PARTY_NOTICES.md`.

## Tests
`pnpm vitest run packages/orchestrator`: fakes for the scheduler (same semantics as `packages/automation`: park and
re-run, kept signals, runAt, timers, cancel aborts), the runtime (v2 `start`/`done`, `Run.report`, `stop`) and models;
`Db.memory()`, a temp agents folder and a hand-moved clock. No network, no real data.

## Nog niet gedaan / hoort bij een ander pakket
- Geen live-test tegen de echte engine en automation; de fakes volgen hun code (park/kept signals/timers) en contract.
- "Specialist stelt een nieuwe collega voor": vraagt een platformtool-id in `PLATFORM_TOOLS` (contracts) en een
  `new-agent`-approval via de ApprovalService (security); `draftAgent` en `installTemplate` zijn er al.
- Ideeënlijst / initiatief (niveau 3 zelf werk starten): vraagt een tool-id en een API-route.
- Team-geheugen, teammappen en teambudget: horen bij memory, security en budget.
- Dagelijkse/wekelijkse samenvatting: notifier (taken melden `summary` met lage prioriteit).
- API-route voor de versiegeschiedenis van agents (`history`/`restore` bestaan hier).
- Evals onder `evals/orchestrator` vallen buiten dit werkpakket.
- Security: de autonomie-1-ondergrens maakt ook `internal`-tools (task_report, kpi_record) "ask"; dat hoort in
  packages/security opgelost te worden.
- Automation: als alleen `reviewCron` van een doel verandert, blijft de `goal-check`-trigger gelijk en wordt
  `nextRunAt` mogelijk niet opnieuw berekend.
- Claims verlopen niet op tijd: ze worden vrijgegeven zodra de houder eindigt, pauzeert of op de gebruiker wacht, en
  een houder die niet meer actief is verliest ze; een tijdslimiet is daardoor niet nodig gebleken.
