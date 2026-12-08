# @teambot/server

The Engine's composition root: HTTP API (Hono 5 + @hono/node-server) for the dashboard, desktop shell and phone,
the live event stream, authentication, and the Windows background service.

## What works (and is tested)

- **Every route of `contracts/src/api.ts`** under `/api/v1`, registered from the `Api` table itself (method, path,
  query and body schemas), with zod validation of query and body. `createApp` throws at start-up if a contract
  route has no handler. Tests run with `responseValidation: "strict"`, so every response is checked against its
  contract schema.
- **Partial wiring:** only `bus` is required. A route whose service is missing answers `503 {"error":"service-unavailable"}`,
  so the engine can be brought up package by package during integration. Missing contract extensions answer `501`.
- **SSE** `GET /api/v1/events?since=<seq>`: replays the durable log in pages, then streams live events, no gaps
  or duplicates between replay and live (subscribe first, replay up to the cut). `Last-Event-ID` (EventSource
  reconnect) wins over `?since`. Heartbeat comments, `retry:` hint, slow clients are closed at a queue limit and
  resume from the log, streams end on shutdown, subscriptions are always released.
- **Auth**
  - Local session token: fresh random token at every start, written to `TEAMBOT_HOME/session-token`. Accepted
    only from a loopback connection with a loopback Host header and URL host (DNS-rebinding guard).
  - Bootstrap `GET /api/v1/session` (loopback only, loopback Host, no foreign Origin) returns the token and sets an
    `HttpOnly; SameSite=Strict` cookie. Can be turned off (`allowLoopbackBootstrap: false`).
  - Cookie auth is refused when a foreign Origin is present (CSRF).
  - Phones: `Authorization: Bearer <device token>` checked with `ChannelGateway.verifyDeviceToken`, from any network.
    Phones cannot create pairing codes, set provider keys, save logins/settings, install skills or revoke other devices.
  - `POST /devices/pair` is public but rate-limited per address (10 per 10 minutes).
  - `?access_token=` is accepted only on `/events` (EventSource cannot send headers).
  - CORS reflects only loopback origins (plus `extraOrigins`).
- **Audit:** every successful mutating API call is appended to `AuditLog` (`api.<route>`, actor `user` or
  `user@device:<id>`, subject = id). Request bodies are never logged or echoed (provider keys!).
- **Today screen** (`GET /today`): pending approvals, open questions of agents waiting for the user, goal progress
  from KPIs (baseline → target, both directions), agents with status, cost today, recent results. Tasks whose
  outcome is `nothing-needed` are not listed as results; they become quiet lines (last 24 hours, one per agent and
  task title, so an hourly routine that keeps finding nothing is one line, not 24).
- **Kill switch** `POST /api/v1/stop-all` (CONTRACT-PROPOSAL): stops running runs, pauses (not cancels) open
  tasks, stops the scheduler, releases agent computers; best effort per item (a failing list or stop is reported
  in `errors`, the rest still stops), audited, `system` event. It does not wait for a draining scheduler before
  stopping the runs that scheduler waits for (bounded wait, 10 s). Phones may call it.
- **Agent drafting** (`POST /agents/draft`): prompt `prompts/server/draft-agent.md` (loaded at runtime), JSON
  schema output, validated; limits enforced in code: autonomy capped at 2, publish/spend/message/system-change stay
  `ask`, no `*` (all tools) wildcard, unique slug, reports to the chief of staff. Bad model output → `502`, nothing saved.
- **Provider keys** (`PUT /providers/:id/key`): stored only in the vault as login `provider-<id>` (`{ apiKey }`),
  never echoed; `GET /settings` derives `hasKey` from the vault, never from the client.
- **Static dashboard:** serves `apps/web/dist` when it exists, SPA fallback to `index.html`, only under a loopback host.
- **Dev fakes** (`src/dev-fakes.ts`, `pnpm --filter @teambot/server dev:fake`): in-memory fakes of every service with
  Dutch demo data (fictional `.example` sites): chief of staff Noor, SEO agent Sem, leads agent Lotte; goals per
  website with KPIs and readings; two pending approvals; a decision where the chief contradicts the user with
  Search Console data (critic on another provider agrees, dissent shown); runs with skills loaded, tool calls and
  evidence; a quiet routine result; routines with calendar; change ledger records (measuring, kept, rejected for
  cooldown); memory, skills with stats, knowledge, learning proposals, logins, providers with usage windows,
  threads, a paired phone. Chat streams a reply word by word, submitted tasks move queued → running → done,
  approvals resolve and update tasks/agents, all as events on a real `EventLog` (in-memory DB, never TEAMBOT_HOME).
- **CLI** (`src/cli.ts`, bin `teambot`, entry `src/main.ts`):
  - `teambot serve [--port 18420] [--host 127.0.0.1] [--fake] [--service]` — single-instance lock
    (`TEAMBOT_HOME/engine.lock`, pid + port, stale/recycled-pid takeover), graceful shutdown on
    SIGINT/SIGTERM/SIGBREAK/SIGHUP or `POST /api/v1/system/shutdown` (local session only), `--service` logs to
    `TEAMBOT_HOME/logs/engine.log` (rotated to `engine.log.1` at 5 MB while running). Exit 0 when another instance already runs, 78 for configuration errors.
  - `teambot service install [--start] | uninstall | start | stop | status` — per-user Scheduled Task "TeamBot
    Engine": logon trigger for the current user only, InteractiveToken + LeastPrivilege (no admin), no time limit,
    restart on failure, IgnoreNew; launched through a `wscript.exe` .vbs that runs node with a hidden window and
    waits (exit 78 is reported as 0 so a config error is not restarted every minute). `stop`/`uninstall` stop the
    running engine gracefully through the API with the session token, falling back to ending the process.
  - Messages in Dutch and English from `i18n/*.json` (`TEAMBOT_LOCALE` or the system locale).
- **`teambot serve` without `--fake`** wires what this package owns for real, persistent in
  `TEAMBOT_HOME/teambot.db`: event log, event index, settings store, template catalog. Everything else answers 503
  until integration (`src/wire.ts` lists the factories).

## Exports (`src/index.ts`)

| Export | Deps object |
|---|---|
| `createApp(deps: AppDeps)` | `services: AvailableServices` (EventBus required; ModelGateway, AgentRuntime, Orchestrator, AgentRegistry, ThreadStore, DecisionCouncil, ChangeLedger, MemoryService, SkillService, KnowledgeService, Scheduler, ApprovalService, Vault, AuditLog, BudgetService, ComputerService, McpHub, ChannelGateway, Notifier, ToolGate, plus server-owned EventIndex, SettingsStore, TemplateCatalog, AgentDrafter and optional SkillAdmin, LearningAdmin, DecisionRecords — all optional), `sessionToken`, optional `version`, `startedAt`, `webDistDir`, `extraOrigins`, `allowLoopbackBootstrap`, `responseValidation`, `stream`, `shutdownSignal`, `onShutdownRequest`, `remoteAddress`, `maxBodyBytes` |
| `runCli(deps: CliDeps)` | `argv`, `env`; optional `platform`, `out`, `err`, `exec`, `fetch`, `spawnDetached`, `waitForStop`, `start`, `nodePath`, `t` |
| `startEngine(deps: EngineDeps)` | `home`; optional `port`, `hostname`, `fake`, `version`, `webDistDir`, `templatesDir`, `services`, `log`, `onShutdownRequest` |
| `createDevFakes(deps?)` | optional `db: Db`, `now`, `simulate`, `stepMs`, `promptsDir` |
| `createEventIndex({ db })`, `createSettingsStore({ db })`, `createTemplateCatalog({ dir })`, `createAgentDrafter({ models, registry?, promptsDir, defaultLanguage? })`, `createSessionToken({ home })`, `stopAll(services, actor)`, `wireServices({ db, templatesDir })` | |

## Reused code

- Windows service design ported from Hermes Agent (MIT), see `THIRD_PARTY_NOTICES.md`. Not copied: Hermes'
  DNS-rebinding weakness on local endpoints (we check Host and URL host on every loopback-trusted path).

## Contract proposals (local types marked `// CONTRACT-PROPOSAL:`)

1. `api.ts`: add `session` (GET `/session`, bootstrap), `stopAll` (POST `/stop-all`, `StopAllResult` in
   `src/stop-all.ts`), `shutdown` (POST `/system/shutdown`, local only) and document `events`.
2. `EventLog`/`EventBus`: run and decision lookups (`run`, `runEvents`, `runsForTask`, `activeRuns`, `proposal`,
   `critique`). Implemented here as read-only SQL on the store's `events` table (`src/event-index.ts`).
3. `DecisionCouncil.records(filter?)` → `{ decision, proposal, critique }[]` (fallback: rebuild from events).
4. `SkillService`: `act(skillId, "enable"|"disable"|"archive"|"pin"|"unpin"|"promote"|"rollback")` and
   `body(skillId)` that does not record a load in a run trace.
5. `KnowledgeService`: `act(proposalId, "approve"|"reject"|"rollback")` for learning proposals.
6. Provider API keys live in the vault as login `provider-<id>` (service `provider:<id>`, secret `{ apiKey }`);
   the providers package should read them there (or `ModelGateway` gets `setKey`).
7. Services should throw errors with a numeric `status` (404, 409) for expected failures; anything else is a 500.
8. Tighter response schemas: `getRun.events` → `TeamBotEvent[]`, `computers` → `ComputerSession[]`,
   `taskAction` `:action` → `"cancel"|"pause"|"resume"`.

## Nog niet gedaan

- Real wiring of the other packages (integration phase; see `src/wire.ts`).
- Agent templates folder (`templates/agents/`) does not exist yet; the catalog returns an empty list until it does.
- HTTPS / remote access for phones outside the home network (plan: Tailscale/Cloudflare Tunnel); the server binds
  to `127.0.0.1` by default, `--host 0.0.0.0` exposes it on the LAN for device tokens only.
- Multi-user Windows PCs: the loopback bootstrap gives the session token to any local user who can reach
  127.0.0.1; disable it (`allowLoopbackBootstrap: false`) and let the desktop shell read the token file instead.
- `stop-all` leaves the scheduler stopped until the engine restarts; there is no `resume-all` yet.
- The Startup-folder fallback that Hermes uses when `schtasks` is denied by policy; wake timers for routines.
- The installed service runs `node src/main.ts` from the repo; the packaged desktop build will need its own path.
- No rate limiting on authenticated routes; per-route body size is one global limit (1 MB).
