# Contract decisions (contracts v2)

Every `CONTRACT-PROPOSAL` from the 17 build reports (`teambot-plan/build-reports*.json`) and the code markers, with
the decision. Duplicates (builder + reviewer, or two packages asking for the same thing) are grouped; sources are
`package:P<n>` as numbered in the reports. Adopt = taken as proposed; adapt = taken in another shape; reject = not
taken (with the reason). Where it landed is in brackets. The per-package to-do lists are in `docs/integration/`.

## 1. Conventions that apply to every package

| Proposal | Sources | Decision |
|---|---|---|
| Injectable clock | evals:P1,P8 | **Adopt.** `type Clock = () => Date`, `systemClock`, `nowIso(clock)`. Every factory takes `now?: Clock` in its one deps object and never calls `new Date()`/`Date.now()` for stored times. `EventLog` takes `{ now }` too [common.ts, store/event-log.ts]. |
| Errors with a status for the API | server:P6, gateway:P18 | **Adopt.** `ServiceError(code, status, message)` plus `errorStatus(err)`: any error with a 4xx `status` and string `code` maps to that status, everything else is 500. Package error classes may stay if they carry both fields [common.ts]. `redeemPairingCode`: unknown/expired code returns `undefined`, invalid platform or push token throws 400. |
| One actor naming rule | memory:P6 | **Adopt.** `actor.user` = `"user"`, `user:<deviceId>`, `channel:<kind>:<sender>`, `agent:<id>`, `system:<pkg>`; `isPersonActor()` [common.ts]. |
| Who stamps evidence time | council:P8 (+ council remaining: cooldown "new data" exception) | **Adapt.** Tool evidence must reference the `ToolCall` id; the handler that receives evidence (change_propose, task_report, council_deliberate) checks it with `ToolContext.lookupCall`, stamps `at` from the recorded call and downgrades unknown references to `kind: "agent"` [common.ts Provenance doc, services.ts ToolContext]. |
| Trace guarantees the scorers rely on | evals:P4,P11 | **Adopt**, as "one publisher per event" in the header of events.ts: gate = run.tool.*, SkillService.load = run.skill.loaded (runId + agentId), council = decision.*, ledger = change.recorded also for rejected, orchestrator = task.* (task.updated carries `step`, also "verify"). |
| Who emits run.tool.*, who calls markApplied, who books spend | engine:P6 | **Adapt.** The ToolGate publishes run.tool.call/result for every gated call (native loop and MCP alike, so CLI agents are traced too) and calls `ChangeLedger.markApplied` after the first successful call; the engine publishes run.tool.* only for CLI-native tools from drivers. Spend: the ModelGateway books every model call with `agentId`; the engine books only CLI driver usage; the gate books `reportCost`. DriverEvent `usage` = increments: **adopt** [events.ts, services.ts BudgetService/DriverEvent]. |
| Provider error codes in contracts | providers:P3,P9 | **Adopt** + three codes the engine needs: `ModelErrorCode` (paused-for-model, model-unavailable, no-model-for-role, requires-driver, budget-exceeded, model-stream-error, structured-output, invalid-model-ref, invalid-request), `ModelErrorInfo`, `modelErrorCode(err)` [provider.ts]. |
| ActionKind for TeamBot's own journaled state | memory:P3,P5 (+ orchestrator remaining: task_create asks every time) | **Adopt** as `"internal"`, `DEFAULT_POLICY.internal = "always"`; policy is now a `partialRecord` defaulting from `DEFAULT_POLICY` [agent.ts]. |
| Platform tool ids and owners | evals:P0,P7; engine:P5 | **Adopt.** `PLATFORM_TOOLS` (id, owner, action, base). `base` tools are always offered by `toolsFor` (still gated). Delegation is `task_report` with outcome `delegate` + `subtasks` (no separate delegate tool); `task_create` is the chief's tool for new top-level tasks. evals drops `TOOL_ALIASES` [tools.ts]. |

## 2. Approvals

| Proposal | Sources | Decision |
|---|---|---|
| `ToolResult.approvalId` on pending-approval, or a gate that waits | engine:P2,P8 (+ engine stub, orchestrator remaining) | **Adopt approvalId; the gate never waits.** `ToolGate.call` returns `gate: "pending-approval"` with `approvalId`; the caller waits with `ApprovalService.waitFor` and re-submits with `ToolCall.approvalId`; the shared helper is `callWithApproval` (engine loop and the MCP server use it). The run is `waiting-approval` meanwhile (run.updated). After a restart the run is interrupted; the task re-runs and the gate reuses the still-pending approval for the identical (agent, tool, input) call instead of asking twice [tools.ts]. |
| `ApprovalService.get(id)` | security:P0,P9 | **Adopt** [services.ts]. |
| `Approval.expiresAt` | security:P1,P10 | **Adopt**; expiry counts as denial [tools.ts]. |
| "Already approved" flag for handlers | computer:P5,P12 | **Adopt** as `ToolContext.approvalId` (fresh approval or remembered grant) [services.ts]. |
| Deciding council decisions | web:P3 | **Adopt the convention:** an Approval of kind `decision` with payload `{ decisionId }` decides it; `Decision.approvalId` links back; POST /approvals/:id is the only decide route [decision.ts, api.ts]. |
| Notifier owns approval alerts | gateway:P4,P13 | **Adopt the rule** (Notifier turns approval.requested into needs-you alerts; nobody else notifies for approvals). `approvalId` on `notify()`: **reject**, not needed with the rule [services.ts Notifier]. |

## 3. CLI agents and MCP

| Proposal | Sources | Decision |
|---|---|---|
| Run scoping for TeamBot's MCP server | engine:P4, mcp:P1,P6, engine:P9 | **Adopt mcp's design**: `McpHub.issueRunAccess({agent, runId, taskId, signal, ttlMs})` -> `{ token, http, stdio, revoke }`. One credential: per-run bearer token mapped to agent/run/task inside the hub; names `TEAMBOT_MCP_URL`, `TEAMBOT_MCP_TOKEN`, header `Authorization: Bearer` [mcp.ts `TEAMBOT_MCP`]. **Reject** the engine's `TEAMBOT_AGENT_ID/RUN_ID/TASK_ID` env and `x-teambot-*` headers (client-asserted ids). `revokeRun(runId)`: **reject**, `revoke()` + signal abort cover it. |
| McpServerConfig options | mcp:P0,P5 | **Adopt** as a zod schema (source, cwd, httpTransport, oauth, trustAnnotations, deferTools, disabledTools, callTimeoutMs) [mcp.ts]. |
| Change ledger for MCP write tools | mcp:P9 | **Adapt:** per server `requireChangeProposal: true | string[]`, off by default (policy "ask" still applies to write tools) [mcp.ts]. |
| status/reconnect/startAuth/finishAuth/detectImports/importServers/close | mcp:P2,P7 | **Adapt:** `status`, `upsert`, `remove`, `startAuth` in the contract; `reconnect`, `finishAuth` (the hub's loopback callback), import and `close` stay on `TeamBotMcpHub` (composition root only). |
| MCP API routes | mcp:P3 | **Adopt** list/upsert/delete/sign-in; OAuth callback stays on the hub's loopback; import routes: **reject for now** (not in the v1 dashboard). |
| `mcp.status` event | mcp:P4,P8 | **Adopt** [events.ts]. |
| Driver: per-turn context, onSession, close | drivers:P0-P5 | **Adopt** all three [services.ts DriverRunRequest/ExternalAgentDriver]. Drivers mount only TeamBot's own server (`TEAMBOT_MCP.serverId`) and drop others (drivers remaining: trustMcpServers). Concurrent runs on one session: ServiceError 409. |

## 4. Runs and the engine

| Proposal | Sources | Decision |
|---|---|---|
| `Run.report` | engine:P0,P8 | **Adopt, extended** to what the orchestrator needs: `RunReport { outcome: RunOutcome, summary, evidence, findings, plan, subtasks, followUps, question, by, reason, retryAt }` with `RunOutcome` = TaskOutcome + delegate, ask-user, stuck, paused. Replaces the orchestrator's WorkOutput extraction [task.ts]. |
| Run id before the run ends | engine:P1 | **Adapt:** `AgentRuntime.start(req) -> { run, done }`; the runtime assigns ids, so no `RunRequest.runId` [services.ts]. |
| `RunRequest.responseSchema` | orchestrator:P1,P11 | **Reject:** `task_report` is the one structured end of a task turn; a second path would drift. |
| `Run.output` | orchestrator:P0,P10 | **Adopt** (capped 20k) [task.ts]. |
| RunStatus `waiting-user` + `run.updated` | engine:P7 | **Adapt:** `run.updated` adopted; a run that asks ends (`paused`, outcome `ask-user`) and the *task* waits (`waiting-user`). No waiting runs across restarts. |
| Orphaned runs after restart | engine:P10 | **Adopt:** `EngineRuntime.recover()` called once by the composition root before anything starts; marks running/waiting-approval runs `failed` with `report.reason "interrupted"` (one engine process per home, so no cross-runtime race). |
| Returned Run has ended | orchestrator:P19 | **Adopt** in the AgentRuntime doc. |
| Malformed tool arguments | providers:P12 | **Adopt** `invalid?: boolean` on the tool-call chunk; raw text: **reject** (not needed to answer with an error). |
| Usage persisted per step | engine remaining | **Adopt** (Run.usage doc). |
| Core tools always visible | engine:P5 | **Adopt** via `PLATFORM_TOOLS.base`. |

## 5. Models and providers

| Proposal | Sources | Decision |
|---|---|---|
| `GenerateRequest.choice` | providers:P0,P6 | **Adopt**; precedence choice > model > role [services.ts]. |
| `embed` reports its model, `kind` query/passage | providers:P1,P7 | **Adopt:** `embed(texts, { kind, signal }) -> { vectors, model }`. Memory, skills and knowledge store the model with vectors [services.ts]. |
| Custom OpenAI-compatible providers in Settings | providers:P2,P8 | **Adopt** `ProviderSettings { enabled, baseUrl, label, compatible: "openai", needsKey, hasKey }` [provider.ts, api.ts]. |
| Where provider keys live | providers:P4,P10, server:P5 | **Adapt to the server's layout:** vault login `provider-<id>` (`providerLoginId`), field `apiKey` (`PROVIDER_KEY_FIELD`); `hasKey` is derived from the vault. |
| Provider state enum + benchedUntil | providers:P5,P11 | **Adopt** `ProviderState` (+ not-installed, logged-out for drivers) [provider.ts]. |
| `role:<ModelRole>` model refs | orchestrator:P2,P12 | **Adopt;** the gateway resolves them, templates default to `role:act` [provider.ts, agent.ts]. |
| Choose whether the local embedding model may be downloaded | owner request (9 Dec), WIRING-REPORT known issue 1 | **Adopt** `Settings.embeddings.allowModelDownload`, default **false** (Hugging Face is not a provider the person chose); `LocalEmbeddingStatus` + GET /embeddings/model, POST /embeddings/model/download (local) [provider.ts, api.ts]. `ProviderState` gets no new value, so older phone apps keep decoding GET /providers. |

## 6. Orchestrator, registry, threads, goals

| Proposal | Sources | Decision |
|---|---|---|
| `Assignment.threadId` / parent task | orchestrator:P3,P13 | **Adopt** `threadId`, `parentTaskId`, `routineId` on Assignment; `threadId`, `routineId` on Task (server:P10 **adopt**) [task.ts]. |
| answer, steps, claim, start/recover, tools | orchestrator:P4,P14 | **Adapt:** `answer`, `steps` in the contract; `start/stop/recover/tools()` stay on the package type (composition root); claims go through the `resource_claim` tool. |
| A chat message answers a waiting task | orchestrator remaining | **Adopt** (Orchestrator.chat doc): a message in a thread whose task waits for the user is the answer; `chat` returns the new run. |
| Templates and drafting on AgentRegistry | orchestrator:P5,P15 | **Adopt** `templates`, `installTemplate`, `draftAgent` (draft: autonomy <= 2, non-read kinds on ask). |
| Agent status survives restarts | orchestrator stubs | **Adopt:** `AgentRegistry.status` is computed from durable state (persisted runs, tasks, `BudgetService.spent`), nothing in memory only [agent.ts doc]. |
| `Routine.goalId` | orchestrator:P6,P16 | **Adapt:** the existing `goal-check` trigger carries `goalId`; defined as a `goal-review` task with `Assignment.goalId`, skipped when the goal is gone or inactive (fixes automation remaining) [routine.ts]. |
| `ThreadStore.get` | orchestrator:P7,P17 | **Adopt.** |
| Gateway: chat attachments, message.created for replies | gateway:P5,P6,P14,P15 | **Adopt** (`chat({ attachments })`; `ThreadStore.append` publishes message.created). |
| `goal.updated`; `task.step` / `task.claim` | orchestrator:P9,P20 | **Adopt** goal.updated; **reject** task.step/claim (task.updated already carries step and claims). |
| `GoalService.remove` | - | Added so DELETE /goals/:id has a service method. |

## 7. Automation

| Proposal | Sources | Decision |
|---|---|---|
| Job fields agentId, routineId, result, finishedAt | automation:P0,P6 | **Adopt** [routine.ts]. |
| `ctl.checkpoint()` | automation:P1 | **Adopt** [services.ts JobControl]. |
| More Scheduler methods | automation:P2, orchestrator:P8,P18, server:P9 | **Adapt:** `getJob`, `jobs`, `cancel`, `pause/resume(scope)`, `handleWebhook`, `registerHandler(..., {timeoutMs})`, `stop({ abort })` in the contract; `retry`, `deadLetters`, `stopWork`, `paused`, `runRoutineNow`, `emitAppEvent`, `summary` stay on `AutomationScheduler`. Wait/signal semantics documented (re-run from the start, early signals kept, `$signals`). |
| `job.updated`; routine.result / routine.missed | automation:P3 | **Adopt** job.updated; **reject** the other two (job.updated carries the result). |
| Wait keys | automation:P4 | **Adopt** `waitKey.approval/task/timer/app` with owners [routine.ts]. |
| RoutineResult schema | automation:P5 | **Adopt** [routine.ts]. |
| Routine -> registered handler | knowledge:P0,P5 | **Adopt** `Routine.job { kind, payload }`; `agentId` optional when `job` is set; `JOB_KIND` and `systemRoutineId` for system routines [routine.ts]. |
| Orchestrator `cancel` in SchedulerDeps | automation:P8 | **Adopt** (package deps; the composition root passes it). |
| Webhook authentication | automation notDone | **Adapt:** optional `Trigger.webhook.token`, public hook route checks it; no HMAC. |
| EmailSource signal | automation:P7 | Package-local, no contract change. |

## 8. Council and change ledger

| Proposal | Sources | Decision |
|---|---|---|
| `Decision.warnings` | council:P0,P7 | **Adopt** [decision.ts]. |
| `Proposal.recommendedOptionIndex`, `Option.isUserIdea` | council:P1 | **Adopt.** |
| Decision status `needs-data` | council:P2 | **Adopt.** |
| Relax evidence on ChangeRecord | council:P3, server:P11 | **Adopt** (rejected records keep what the agent sent). |
| `metricDirection` | council:P4 | **Adopt**, plus `baseline` and `decisionId` on ChangeProposal [change.ts]. |
| `ChangeLedger.stats` + route | council:P5 | **Adopt** `ChangeLedgerStats` and GET /changes/stats. |
| rejectionCode, necessity, rollbackTaskId | council:P6 | **Adopt**, plus `result`, `verdict`, `measuredAt`. |
| `ChangeLedger.get` | security:P5,P14 | **Adopt.** |
| Cooldown race / applied records authorising more calls | council:P9, security:P17 (+ security remaining) | **Adopt one rule** in `ChangeLedger.authorize`: only the proposing agent; `proposed` any time; `applied`/`measuring` only within the same task; refused when another change of the same resource and kind was applied after this record was created. |
| `DecisionCouncil.records` | server:P2 | **Adopt** `DecisionRecord {decision, proposal, critique}`; GET /decisions returns it. |
| Measurement flow end to end | council stubs | **Specified** in change.ts: markApplied -> `change.measure` job -> measure hook or `change-measure` task + `change_evaluate` tool -> evaluate -> `change.measured`. |

## 9. Memory

| Proposal | Sources | Decision |
|---|---|---|
| `contextFor(..., { sessionId })` | memory:P0,P5 | **Adopt** (options object: `maxTokens`, `sessionId`). |
| batchId, dream result, undoBatch | memory:P1,P5 | **Adopt** + POST /memory/batches/:id/undo. |
| entities, upsertEntity, history, editCore, coreEntries | memory:P2,P5 | **Adapt:** `history` adopted (+ route); the rest stays on `TeamBotMemory` (only memory's own tools use it). |
| `write` accepts input type | memory:P4 | **Adopt** `MemoryDraft`. |
| memory_search declares reads-untrusted | memory:P7 | **Reject:** every search would taint the run and block all external effects; web-sourced items are fenced as untrusted in `contextFor` and results, injection-flagged items are never returned. |
| CapturedFact schema | evals:P2,P9 | **Adapt** to memory's real capture schema `{ items: [...] }` (not `{ facts }`) plus `CaptureVerdicts`; evals' scripted model follows it [memory.ts]. |
| MemorySearch.agentId = "search as this agent"; empty query = recent | evals:P5,P12, web:P6 | **Adopt** (docs). |

## 10. Skills

| Proposal | Sources | Decision |
|---|---|---|
| Scan finding severity, ruleId, description | skills:P0,P7 | **Adopt.** |
| `recordOutcome` | skills:P1,P8, engine:P3 | **Adopt** `recordOutcome(runId, outcome)`; skills knows the loads of the run, so no skill list in the call; idempotent per run. |
| readReference, indexText, loadsForRun | skills:P2,P9 | **Adapt:** `loadsForRun` adopted; `readReference` stays behind the `skill_read` tool; `indexText` stays package-level (the engine renders `SkillOffer`). |
| versions/diff/restore/... | skills:P3,P10 | **Adapt:** `create`, `act`, `body`, `proposeVersion`, `curate` in the contract; the version and proposal admin stays on `TeamBotSkillService`. |
| `supersededBy`; `shadowVersion` | skills:P4,P11 | **Adopt** supersededBy; **reject** shadowVersion (shadow is per version: `skill.version` events). |
| `load(..., agentId)` | skills:P5,P12 | **Adopt.** |
| `skill.version` event | skills:P6,P13 | **Adopt** (`SkillVersionState`, incl. restored). |
| act/body for the API | server:P3 | **Adopt** (`SkillAction` enum incl. rollback). |
| install kind "file" | evals:P3,P10 | **Adopt** (doc). |
| Agent-created skill makes itself mandatory | skills remaining | **Adopt a rule:** only person actors may set `requiredForTaskTypes` in `create` [skills.ts CreateSkillInput]. |

## 11. Knowledge

| Proposal | Sources | Decision |
|---|---|---|
| removeWatcher, setProposalStatus, confirm, recordOwnResult, get | knowledge:P1,P6, server:P4 | **Adapt:** `removeWatcher`, `get`, `act(id, LearningAction)` in the contract; `confirm`/`recordOwnResult` stay internal. |
| LearningProposal runId optional + source + target | knowledge:P2,P7 | **Adopt** (no more `fwd_<hash>` pseudo ids). |
| `Watcher.trust` | knowledge:P3,P8 | **Adopt.** |
| `knowledge.added` | knowledge:P4,P9 | **Adopt.** |
| `KnowledgeItem.sourceTrust` | knowledge:P10 | **Adopt.** |

## 12. Computer, host control, logins

| Proposal | Sources | Decision |
|---|---|---|
| ComputerService extras | computer:P0,P7 | **Adapt:** `screencast`, `stationScreencast`, `finishLoginStation`, `cancelLoginStation`, `hostState`, `allowHost`, `stopHost`, `reportPresence` in the contract; `checkLogins` runs as system job `computer.check-logins`; `workspace`, `close` stay package-level. |
| Live view and host routes | computer:P1,P8 | **Adopt:** `LiveRoutes` (MJPEG, `?access_token`), station finish/cancel, GET /host, POST /host/allow, /host/stop. |
| computer.session, host.control events | computer:P2,P9, desktop:P1 | **Adopt**, plus `login.station`. |
| HostControl queue + stoppedUntil | computer:P3,P10 | **Adopt.** |
| browser-session secret layout | computer:P4,P13 | **Adopt** (Login doc). |
| Login checkUrl + loggedInSelector | computer:P6 | **Adopt.** |
| Require sites for browser-session logins | computer:P11 | **Reject** as a schema refinement (breaks `.extend`/`.partial`, and a login can be created before its sites are known); `applyLogins` skips logins without sites. |
| Host tools need the desktop safety net | desktop:P7 | **Adopt:** host input tools refuse without a presence report from the last 90 s (`Presence`, POST /presence). |
| Login access AND vs OR | security:P7,P16 | **Adopt OR** in one shared function `loginUsableBy` (computer switches from AND). |

## 13. Gate, budget, vault

| Proposal | Sources | Decision |
|---|---|---|
| `ToolContext.reportCost` | security:P2,P11 | **Adopt.** |
| stopAll/resumeAll/halted | security:P3,P12 | **Adopt.** |
| `ToolGate.search` | security:P4,P13 | **Adopt.** |
| budget.limit unit; BudgetService task scope | security:P6,P15 | **Adopt** the unit; **reject** the task scope (the orchestrator enforces `Budget.usdPerTask` from `Task.usage`). |
| ToolDescriptor timeoutMs, costEstimateUsd | security:P8 | **Adopt.** |

## 14. Server, desktop, web, gateway API

| Proposal | Sources | Decision |
|---|---|---|
| `startEngine` signature | desktop:P0,P9 | **Adopt** `StartEngine`, `EngineStartOptions` (host, port, resourcesDir, signal, launchedBy), `EngineStartResult` [system.ts]. |
| One port | desktop:P4,P8 | **Adopt 4848** (`DEFAULT_ENGINE_PORT`, set at integration; was 8790; desktop, web and server all read the constant, TeamBot 4 keeps 4747). The server drops 18420. |
| Scheduled Task names, env vars | desktop:P4,P6 | **Adopt** `ENGINE_TASK_NAME`, `WAKE_TASK_NAME`, `ENV` (`TEAMBOT_RESOURCES_DIR` holds prompts/, templates/, skills/). |
| session, stop-all, shutdown routes | desktop:P2,P3,P10,P11, server:P0,P8 | **Adopt** + POST /resume-all (server notDone). `SESSION_COOKIE = "tb_session"`. |
| events `?types=` filter, SSE docs | desktop:P5, web:P7,P9 | **Adopt** [api.ts LiveRoutes]. |
| EventLog lookups into store | server:P1 | **Reject:** runs come from `AgentRuntime.get/list` (persisted), decisions from `DecisionCouncil.records`, run traces from `EventBus.forRun`; the server's event index goes away. |
| Tighter response schemas | server:P7, web:P1,P4 | **Adopt** (`getRun.events: TeamBotEvent[]`, `computers: ComputerSession[]`, `:action` enums for tasks, skills, learning; learning uses `approve`, not `accept`). |
| listRuns | web:P2 | **Adopt** GET /runs. |
| Message cards | web:P0 | **Adapt:** `CardData` map of known card schemas (table, approval, proposal, goal, change); `Message.cards` stays open so MCP Apps and unknown cards still validate. |
| Channels config + audit verify | web:P5 | **Adopt** `Settings.channels` (`ChannelSettings`), GET /channels, GET /audit/verify; secrets via PUT /logins/:id/secret. |
| Serve the dashboard, inject a meta token | web:P8 | **Adapt:** same-origin serving adopted; the token comes from GET /session (cookie), no meta injection. |
| Sender roles, push token renewal, VAPID key, senders, status | gateway:P0,P1,P2,P9-P11 | **Adopt** [services.ts ChannelGateway, api.ts]. |
| Presence; flushSummary | gateway:P3,P12 | **Adopt** `Notifier.reportPresence` (also feeds computer); `flushSummary` runs as system job `notifier.summary`. |
| Device without pushToken | gateway:P7,P16 | **Adopt** `DeviceView { hasPush }`. |
| device.paired / revoked / sender.paired | gateway:P8,P17 | **Adapt** into one `pairing.changed` event. |
| Eval report for the dashboard | evals:P6,P13 | **Adapt:** `EvalSummary`/`EvalMetric` + GET /evals/latest; the full report stays in evals. |

## 15. Not changed, on purpose

- No new features beyond docs/PLAN.md: no import routes, no per-device notification preferences, no team budgets.
- `services.ts` keeps only what another package or the HTTP API calls. Lifecycle (`start`, `stop`, `close`,
  `recover`, `sweep`, `refresh`) stays on each package's own extended type and is called by the composition root.

## 16. Fixes from the verify report (VERIFY-REPORT.md section 6)

| Proposal | Sources | Decision |
|---|---|---|
| Tool failures the model can act on | verify 6.6 (memory tool failures looked successful in the run timeline) | **Adopt** `ToolFailure(message, output)` [tools.ts]: a handler throws it for an expected failure; the gate answers `ok: false`, `error` = message, `output` = the detail (current entries, closest matches, who holds a claim). The run trace, the call record (`lookupCall`, so a failed call is never tool evidence) and the audit log say not ok; the engine passes the detail to the model as before. Returning `{ success: false }` as a normal output is no longer allowed: memory tools, `notify`, `knowledge_search` and a refused `resource_claim` throw it now. |
| Recently decided approvals for the inbox | verify 6.1 ("Recent afgehandeld" never showed anything) | **Adopt** `ApprovalService.decided({ since?, limit? })` (approved, denied and expired, the most recently decided first, default 20) [services.ts] and the query `GET /approvals?status=decided&since=&limit=` [api.ts]. Additive: without `status` (or with `status=pending`) the route answers exactly as before, pending only and oldest first, which is what the iPhone app reads. |
| The device dashboard cookie outlives an app restart | coordinator follow-up (the iPhone app showed the sign-in page after every restart) | **Adopt** `DEVICE_COOKIE_MAX_AGE_S` (30 days) [system.ts]; POST /devices/dashboard-session sets `tb_device` with `Max-Age` next to the unchanged `Path=/; HttpOnly; SameSite=Strict` and no `Domain` (host-only). Still read on GET and HEAD only and checked against the live device record on every request, so unpairing ends it at once. Additive. |
| One language for what the engine writes for the person | verify 6.2 (approval cards, routine names and the goal-check routine followed the agent's language, not the dashboard's) | **Adopt "the engine writes in the language from Settings"**, not structured fields plus i18n keys (the two are not mixed): every text the engine writes for the person (approval titles and explanations of the gate, the council and the computer's host approvals; decision texts, warnings and the critic's findings; change rejection reasons and lessons; notifications; engine-written task results and titles; chat system messages; routine names and the goal-check instruction; knowledge watcher routines and the forwarded-link verdict; MCP and skills notices) is written in `Settings.locale`, read through a getter when the text is written. Text only an agent reads (prompts, tool errors, authorize refusals, subtask summaries for the parent) keeps the agent's `language`. Names the engine gave (system, goal-check and watcher routines) are rewritten when Settings.locale changes and on start; a name the person chose is kept. The dashboard follows Settings.locale (it adopts the saved value and saves a switch from the sidebar or the command bar), except on demo data. No contract shape changes: package deps gain `locale?: () => Locale` (security, council, ledger, computer, knowledge) or accept a getter next to the fixed value (automation, skills, mcp, orchestrator, goals), and `GoalServiceImpl.relabel()`. Texts already written (stored approvals, sent notifications) stay as they were. |
| Approval titles say what the call will do | verify 6.4 ("Chef-staf wil site_publish gebruiken"), practice test on v5 (CLI cards "Chef-staf: web-search" with raw JSON as explanation) | **Adopt a describer per tool, registered next to the handler**: `ToolCallDescriber = (input, locale) => string \| undefined` returns a verb phrase that completes "{agent} wil …" / "{agent} wants to …" [tools.ts]; `ToolGate.register(descriptor, handler, opts?: ToolRegistration)` with `ToolRegistration = { describeCall? }`, and `ToolEntry = { descriptor, handler, describeCall? }` is what tool factories return (`ComputerService.tools(): ToolEntry[]`) [services.ts]. Helpers for describers and the fallback: `describeWith(...phrases)` (the first `{ nl, en }` phrase whose `{fields}` all have a value), `callValue` (one line, shortened), `callFields` (main input fields as "field: value", secret fields left out by `SECRET_FIELD`, which the audit log's redaction now shares) [tools.ts], and `resourceLabel` ("site:example.nl/page:/kopen" → "example.nl/kopen") [change.ts]. The gate builds the title in Settings.locale from, in order: the change the call carries out (the proposal's kind and resource), the tool's describer (a throwing describer is ignored), its action with `callFields`. Every core tool has a describer; MCP tools get one from the tool's title and the server's label; skills register no tools of their own (they are instructions), so they need no hook. CLI tools (Claude Code, Codex, ACP) never reach the gate: the engine titles their cards per canonical driver tool id (shell, edit, read, search, web-search, web-fetch, subagent, mcp:server:tool, other) with `EngineDeps.locale?: () => Locale`, and the driver's description lists the command, path, URL or query, or `callFields`, never JSON. Not adopted: a free-text title the model writes with each call (it can be misleading; the card should describe what will run). Cards written before stay as they were. |

## 17. Fixes after practice run 2 (PRAKTIJKTEST.md, "Opgelost na run 2")

All changes are additive: an optional field, an optional method or a new helper. Clients that do not know them (the
iPhone app reads `/approvals` and `/today`) keep working.

| Change | Why (run 2) | Decision |
|---|---|---|
| One form of a resource key | fault 6: "warmtewijzer.example/warmtepomp-kosten/:title" became the card title, and the same page under another spelling escaped the cooldown | **Adopt** `normalizeResourceKey(key)` [change.ts]: site keys become `site:<host>` or `site:<host>/page:<path>` (scheme, `www.`, trailing dot, query, fragment, a `:field` suffix and a trailing `/` dropped, host lowercased; the home page stays `/`); other keys keep their text with the scheme lowercased. The ledger stores and filters by it (old records are normalised once at start) and the orchestrator normalises claims. `resourceLabel(key)` normalises first, so the readable label stays separate from the key. |
| The critic's verdict on the approval | fault 2: the critic said "questionable", the card did not | **Adopt** `ChangeRecord.necessityReason?` (the critic's reason next to `necessity`) [change.ts] and `Approval.critic?: { necessity, reason? }` [tools.ts]. The gate sets it for a call that carries out a change and also writes it into `explanation` (doubt first, agreement last), so clients that show only the explanation show it too; council decision approvals carry it the same way. |
| Usage without cache reads; turns are agent turns | fault 7: 815,071 "tokens" were mostly cache reads, and every side call counted as a CLI turn | **Adapt docs, no shape change**: `BudgetUsage.tokens`, `AgentStatus.tokensToday` and `Budget.tokensPerDay` count input + output without cache reads (`inputTokens - cachedInputTokens`); `turns`/`turnsToday`/`Budget.turnsPerDay` count agent turns on an agent CLI only, a one-shot side call books `UsageMeta` without `turns` [common.ts, services.ts, agent.ts]. Side calls are not shown as a separate count. |
| The planned start of a follow-up | fault 5: a check task "waited" four weeks shown only as queued | **Adopt** `Task.startAt?` [task.ts]: a queued task does not start before it; the dashboard shows "Gepland voor <datum>". A follow-up that falls within 3 days of the ledger's `measureAt` for a change of the task is not created at all: the ledger's measurement is the only one. |
| Dedupe for writes from other packages | fault 9: the same lesson twice from two runs of one task | **Adopt** `MemoryService.remember?(draft, actor): Promise<{ item, stored }>` [services.ts]: `write()` with the dedupe of `captureFromTurn` (same text, near-identical item, the relation model's duplicate), within the draft's scope; `stored: false` returns the item that already says it. Knowledge activates learned lessons and memories through it; callers without it use `write()`. |

Package-level, not in the contracts: `OrchestratorDeps.changes` (the ledger, so verification sees the task's changes
and the approvals decided in its runs), `SubmitOptions.proposedDoneWhen` and `Understanding.later` (the chief's
done-when is rewritten into conditions the owner can meet; a measurement weeks later moves out of the task), and
`KnowledgeLimits.skillPatchMinTasks` (a skill patch needs proposals from 2 distinct tasks before it goes to the skills
service on its own).
