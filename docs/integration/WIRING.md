# Wiring the engine (apps/server composition root)

One function in apps/server builds every service (`wireServices(opts)`), used by `startEngine`, by `pnpm dev` and
by evals (with a scripted ModelGateway). It takes the paths (`home`, `resourcesDir`), a `Clock` and the settings
store, and returns the services plus `start()` and `stop()`. Packages never import each other; this file is the only
place that knows all of them.

## 1. Factory order and deps

Cycles are broken with forwarding objects (`fwd.orchestrator`, `fwd.notifier`, `fwd.goals`, `fwd.registry`): a
small object whose methods call the real service once it is set. Nothing calls a forwarded dependency before
`start()`; each factory below only stores its deps.

| # | Service | Factory | Deps (beyond `db`, `now`) |
|---|---|---|---|
| 1 | db, bus, settings | `Db.open(paths.db)`, `new EventLog(db, { now })`, settings store (server) | home |
| 2 | audit | `createAuditLog` | - |
| 3 | vault | `createVault` | dir `home/vault`, events, audit. Creates the master key once. |
| 4 | budget | `createBudgetService` | events, agents = `fwd.registry` |
| 5 | drivers | `createDrivers` | per-driver options from settings (CLI paths) |
| 6 | models | `createModelGateway` | getRouting/getProviders = settings getters (`routing`, `providers`), getSecret = `vault.getSecret(providerLoginId(id))`, events, budget, drivers (for `status()`), modelsDir `home/models`, allowModelDownload = `settings.embeddings.allowModelDownload` getter, now. Its `localEmbedding` is `services.embeddings` (GET /embeddings/model) |
| 7 | scheduler | `createScheduler` | bus, notifier = `fwd.notifier`, orchestrator = `fwd.orchestrator` (submit, getTask, cancel), goals = `fwd.goals`, wake timer (`createWindowsWakeTimer`), promptsDir |
| 8 | approvals | `createApprovalService` | events, audit, scheduler (signals `waitKey.approval`) |
| 9 | registry | `createAgentRegistry` | events, models (draftAgent), agentsDir `home/agents`, templatesDir `resources/templates/agents`; set `fwd.registry` |
| 10 | threads | `createThreadStore` | events |
| 11 | memory | `createMemoryService` | models, events, agents = registry, memoryDir, promptsDir |
| 12 | ledger | `createChangeLedger` | events, createTask = `fwd.orchestrator.submit`, scheduler, memory, models, agents = registry, measure = glue A |
| 13 | council | `createDecisionCouncil` | events, models, agents = registry, approvals |
| 14 | gate | `createToolGate` | events, audit, approvals, budget, vault, changes = ledger, policy = `settings.security.denyTools` getter, registry (login checks) |
| 15 | skills | `createSkillService` | bus, models, tools = gate, scheduler, agents = registry, notifier = `fwd.notifier`, home, builtinDir `resources/skills`, promptsDir |
| 16 | knowledge | `createKnowledgeService` | models, events, scheduler, vault, agents = registry, memory, skills, promptsDir |
| 17 | computer | `createComputerService` | events, vault, agents = registry, approvals, audit, scheduler, launcher (`createPlaywrightLauncher`) |
| 18 | mcp | `createMcpHub` | vault, events, agents = registry (read at call time), approvals (for `callWithApproval`) |
| 19 | runtime | `createAgentRuntime` | bus, db, models, tools = gate, skills, memory, knowledge, budget, changes = ledger, approvals, threads, drivers, mcp, promptsDir, workdirFor |
| 20 | goals | `createGoalService` | scheduler, registry; set `fwd.goals` |
| 21 | orchestrator | `createOrchestrator` | events, registry, runtime, scheduler, models, threads, goals, memory, notifier = `fwd.notifier`, budget, `limits.chatHistory = 0`; set `fwd.orchestrator` |
| 22 | gateway | `createChannelGateway` | bus, vault, orchestrator, approvals, audit, channels = `settings.channels`, mediaDir |
| 23 | notifier | `createNotifier` | bus, gateway, approvals, vault, settings (`notifications`), push senders; set `fwd.notifier` |

Then register:
- Platform tools from their owners into the gate: `createMemoryTools(memory)`, `createSkillTools(skills)`,
  council tools (change_propose, change_evaluate, council_deliberate), orchestrator `tools()` (task_create,
  task_status, resource_claim, kpi_record), knowledge_search, gateway `notify`, `computer.tools()`. The engine
  registers its own `task_report` and `ask_user`. MCP tools arrive through `mcp.connectAll(gate)` at start.
- System jobs and their routines (`systemRoutineId(kind)`, no agent, `quietWhenNothing`):
  `memory.dream` (nightly) -> `memory.dream()`; `skills.curate` (weekly) -> `skills.curate()`;
  `notifier.summary` (daily, user's summary time) -> `notifier.flushSummary()`; `security.sweep` (hourly) ->
  approval expiry + row cleanup; `computer.check-logins` (daily) -> `computer.checkLogins()`. Package handlers
  register themselves: `task.run` (orchestrator), `routine.run` (automation), `knowledge.watch` (knowledge),
  `change.measure` (ledger).

## 2. Glue the composition root owns

- A. Change measurement: `ledger.measure(record)` = the newest `KpiReading` of a goal KPI whose `measure` equals
  `record.metric`, taken at or after `record.measureAt`; `undefined` when there is none (the ledger then creates
  the `change-measure` task and the owning agent calls `change_evaluate`).
- B. Council decisions: the council subscribes to `approval.resolved` itself; nothing to glue beyond passing
  `approvals`.
- C. Presence: POST /presence -> `notifier.reportPresence(p)` and `computer.reportPresence(p)`.
- D. Settings change -> `gateway.configure(settings.channels)`; models and gate read settings through getters.
- E. Agent status for the API: `registry.status(id)` (computed from runtime, tasks, budget; see orchestrator.md).
- F. Stop-all / resume-all: see server.md for the order.
- G. Provider keys: PUT /providers/:id/key -> `vault.upsertLogin({ id: providerLoginId(id), kind: "api-key",
  service: "provider:" + id })` + `vault.setSecret(..., { apiKey })`.

## 3. Startup order (`start()`)

1. `db.migrate` runs inside the factories; take the single-instance lock on `home` (second engine ->
   `{ ok: false, reason: "already-running" }`).
2. `runtime.recover()` - interrupted runs become `failed` / `interrupted` before anything reads them.
3. `registry.sync()` (agent files), `skills.refresh()`.
4. `mcp.connectAll(gate)` (never throws; servers connect in the background) and `mcp.serveTeamBotTools(gate)`.
5. `gateway.configure(settings.channels)` then `gateway.start()`.
   Then `embeddings.apply()`: with downloading allowed and the local embedding model missing, its one-time download
   starts in the background (never awaited). PUT /settings calls it again when `embeddings` or `routing.embedding` changed.
6. `orchestrator.start()` (recovers open tasks: re-enqueues `task.run` for tasks whose run was interrupted).
7. `scheduler.start()` - last, so every handler is registered and every forwarded dep is set before a job runs.
8. HTTP listen on `127.0.0.1:<port>`, write the session token file, serve the dashboard.

## 4. Shutdown order (`stop()`, reverse)

1. Close HTTP (refuse new requests) and SSE/MJPEG streams.
2. `scheduler.stop()` (graceful: running jobs finish up to the grace period, then abort).
3. `orchestrator.stop()`; active runs are stopped (they end as `stopped`; whatever is still running at exit is
   marked `interrupted` by `recover()` on the next start).
4. `gateway.stop()`, notifier timers.
5. `mcp.close()` (stdio servers as process trees), `drivers` `close()`, `computer.close()`.
6. `memory.flush()` / `skills.close()` where present, then `db.close()` and release the lock.

## 5. Kill switch vs shutdown

Stop-all keeps the engine up: gate halted, host control stopped, scheduler stopped with `abort`, open tasks paused,
runs stopped, computers released. Resume-all lifts the gate and scheduler halt; tasks stay paused until resumed one
by one.
