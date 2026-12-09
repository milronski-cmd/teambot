# @teambot/server

The engine's composition root: it wires every platform package (`wireServices`), serves the HTTP API (Hono 5 +
@hono/node-server) for the dashboard, desktop shell and phone, runs the live streams and authentication, and installs
the Windows background service.

## What works (and is tested)

- **Every route of `Api` (contracts/src/api.ts)** under `/api/v1`. Routes are registered from the table itself:
  method, path, `params`, `query`, `body` and `auth`. `createApp` throws at start-up if a contract route has no
  handler. In the tests every response is checked against its contract schema (`responseValidation: "strict"`).
  - `auth: "local"` accepts only the local session (Bearer or the `tb_session` cookie), never a device token. That
    covers agents, teams, logins, providers, settings, MCP servers, skill install, pairing codes, presence and
    shutdown, so a phone cannot raise an agent's autonomy or change its policy.
  - `auth: "public"` covers health, hello, pair, session (loopback only) and hooks (routine token).
  - `GET /hello?device=&nonce=` lets the phone check it reached the PC it paired with before its token leaves the
    phone: the proof is an HMAC keyed with the SHA-256 of the device token (all the engine keeps of it), see `Hello`
    in the contracts. No proof for an unknown or revoked device.
  - Errors: `{ error: code, message }` with the status from `errorStatus(err)`. 503 means a service is not wired
    (`detail.service`). Unknown errors become `500 { error: "internal" }` and are never echoed.
- **Live streams (`LiveRoutes`)**
  - SSE `/events`:
    - replays the durable log after `since` (or `Last-Event-ID`), then streams live with no gap or duplicate;
    - `?types=a,b,run.` filters by exact type or prefix, both in the replay and live;
    - heartbeats, a `retry:` hint, closes slow clients at a queue limit (they resume from the log), and ends on shutdown.
  - MJPEG `/computers/:agentId/live` and `/logins/:id/station/live` (local only):
    - `multipart/x-mixed-replace`, usable as `<img src>`;
    - the source stops when the client leaves or the engine stops;
    - watching never starts a computer.
  - Both stream kinds accept `?access_token=` and are capped at 16 open streams per principal (429 above).
- **Auth**
  - A fresh session token is written to `TEAMBOT_HOME/session-token` on every start. It is accepted only from a
    loopback connection whose Host header and URL host are loopback (DNS-rebinding guard).
  - `GET /session` (loopback only) returns the token and sets an `HttpOnly; SameSite=Strict` cookie.
  - Browsers treat every localhost port as the same site, so CORS and cookie auth only allow the engine's own origin
    (Origin host = the loopback Host the request went to) plus `extraOrigins`. When `launchedBy: "dev"`, those
    extra origins are the Vite dev server (`localhost:5173` / `127.0.0.1:5173`).
  - Phones send `Authorization: Bearer <device token>`. A device may only change or unpair itself.
  - **Network access** (`Settings.network.enabled`, off by default; `src/network.ts`, `src/remote-access.ts`). Off:
    the engine listens on `127.0.0.1` only, and the remote-access gate (first middleware, every path) refuses any
    request that is not from this PC (loopback connection *and* loopback Host) with 403 `network-access-off`, also
    over a proxy such as Tailscale Serve. On: one extra listener per LAN address (private IPv4, hypervisor adapters
    skipped) and Tailscale address (100.64.0.0/10) on the same port, re-synced every 30 s and after every settings
    save (no restart; turning it off closes the listeners and their open connections at once). A request from
    another host then needs a paired device token in the Authorization header; only `GET /health`, `GET /hello`
    and `POST /devices/pair` pass without one (401 `unauthenticated` otherwise, also for hooks, the session bootstrap
    and CORS preflights). Tokenless requests from another host are limited to 60 per minute per address. Tokens in
    the URL (`?access_token=`) and the session token never work from another host. `GET /network` lists the
    addresses; the pairing QR code carries them (`host=` per address, LAN first) and the response repeats them in
    `hosts`.
  - **Dashboard on a paired device** (`src/dashboard-lock.ts`). The pages and assets go only to this PC and to paired
    devices. The iPhone app's web view stores the device token in `localStorage["teambot.token"]` before any script
    runs and loads a page without credentials; another host without the device cookie gets a small sign-in page
    (401, `no-store`, CSP with only its own hashed script, none of the dashboard's code). Its script trades the
    token for the `tb_device` cookie with `POST /devices/dashboard-session` (token in the Authorization header,
    Origin required and equal to the Host; `HttpOnly; SameSite=Strict; Path=/`, host-only) and reloads; a browser
    without a token can pair there with a code. The device cookie counts only on GET and HEAD (pages, assets, live
    views, reads), so it can never change anything; writes need the header. A revoked device's cookie stops working
    at once. The dashboard's live views use the cookie instead of `?access_token=` on a paired device.
  - `POST /devices/pair` is rate-limited per address (10 per 10 min) and passes the address as `clientKey`.
    Unauthenticated `POST /hooks/*` is limited to 120 per minute per address (from this PC only).
  - JSON bodies with `__proto__` keys are refused (400). The body limit is 1 MB.
- **Audit:** every successful mutating API call becomes `api.<route>` (actor `user` or `user:<deviceId>`, subject = id).
  Bodies are never logged or echoed (provider keys).
- **Kill switch:** `POST /stop-all` returns `StopAllResult`. It runs in this order:
  1. `toolGate.stopAll()`
  2. `computer.stopHost()`
  3. `scheduler.stop({ abort: true })`, waiting at most 10 s
  4. pause the open tasks
  5. stop the runs (`runtime.list` plus `registry.status().currentRunId`)
  6. release the computers

  Each step is best effort and failures go into `errors`. The kill switch is audited and publishes a `system` event.
  `POST /resume-all` lifts the gate halt and starts the scheduler again. Paused tasks stay paused.
- **Routes with glue**
  - Today screen: quiet lines per routine, or per agent and title.
  - `POST /presence` goes to `notifier` and `computer`. `GET /evals/latest` reads the newest valid
    `TEAMBOT_HOME/evals/reports/*.json` as `EvalSummary`, skipping `latest-*` baselines and broken files.
  - Provider keys are stored in the vault as login `providerLoginId(id)` with `{ apiKey }` and never echoed.
    `hasKey` is derived from the vault on every read.
  - `PUT /logins/:id/secret`.
  - `PUT /settings` calls `gateway.configure(settings.channels)`. Models and the gate read settings through getters.
  - The webhook token is read from `x-teambot-hook-token`, then `?token=`, then the Bearer token. The delivery id
    is read from `x-teambot-delivery`, `x-github-delivery` or `idempotency-key`.
  - `answerTask` is registered before `/tasks/:id/:action`.
- **Wiring (`src/wire.ts`, `wireServices`)**
  - Composes all 13 platform packages in the WIRING.md order. Cycles go through forwarding objects.
  - The council is built before the ledger, because the ledger marks council decisions executed.
  - Platform tools are registered in the gate; a refused tool is logged. Glue A (change measurement from KPI
    readings) lives here.
  - Five system routines are created once with `systemRoutineId(kind)`, no agent and `quietWhenNothing`. Their names
    follow the locale, and the person's edits are kept. Their handlers are registered right after the scheduler.
  - `start()` and `stop()` follow WIRING.md sections 3 and 4. Optional steps log their failures; the critical ones
    (runtime recover, orchestrator, scheduler) fail the start.
  - Evals can use the same composition: `wireServices` takes `models`, `drivers`, `bus` and `settings`.
  - `src/wiring/packages.ts` binds the real packages (`satisfies PackageFactories`). It is loaded at runtime by
    `loadPackageFactories()`, which names any missing factory. It is kept out of this package's typecheck so the
    package checks on its own.
- **Engine (`startEngine` / `startEngineWith`)**
  - Implements the contract's `StartEngine`. Options come from `EngineStartOptions`, then `ENV`, then defaults
    (`DEFAULT_ENGINE_PORT`, host `127.0.0.1`).
  - Start order: single-instance lock (`already-running` with the holder's port), then a port check before any
    service starts (`port-in-use`), then the real wiring in `TEAMBOT_HOME/teambot.db` (or demo fakes with `fake`),
    then the session token, then listening.
  - `stop()` or aborting `signal` closes HTTP and the streams, then the services in reverse order, then the database
    and the lock. A failed start cleans up and frees the lock.
- **CLI and Windows service**
  - `teambot serve [--port] [--host] [--fake] [--dev] [--service]`. Exit 0 when another instance already runs, 78 on
    a configuration error. `--service` logs to `TEAMBOT_HOME/logs/engine.log`, rotated at 5 MB.
  - `teambot service install [--start] | uninstall | start | stop | status`. It installs a per-user Scheduled Task
    `\TeamBot\Engine`: logon trigger, InteractiveToken + LeastPrivilege, hidden `wscript` launcher, restart on
    failure. When `schtasks` is denied (any language), times out or fails without output, it installs a
    Startup-folder entry instead. Only one autostart mechanism is active at a time.
  - Messages in Dutch and English (`i18n/*.json`).
- **Dev fakes** (`src/dev-fakes.ts`, `pnpm --filter @teambot/server dev:fake`) is the demo backend with Dutch demo
  data on an in-memory DB (never TEAMBOT_HOME). It follows the v2 contracts:
  - the ledger returns rejected records instead of throwing;
  - approvals carry `expiresAt`;
  - the gate halts on stop-all;
  - webhooks answer 401 for unknown paths;
  - the live views send real JPEG frames;
  - `council.records`, `runtime.list` and `bus.forRun` are implemented;
  - pairing, devices and channel senders work.

## Exports (`src/index.ts`)

| Export | Deps |
|---|---|
| `startEngine` (contract `StartEngine`) / `startEngineWith(opts, extras?)` | `EngineStartOptions`; extras: `env`, `services`, `factories`, `wire`, `now`, `extraOrigins`, `log`, `onStopped` |
| `wireServices(opts: WireOptions)` | `db`, `home`, `resourcesDir`, `factories`; optional `now`, `bus`, `settings`, `models`, `drivers`, `wakeTimer`, `baseUrl`, `timeZone`, `log` |
| `loadPackageFactories(specifier?)`, `FACTORY_NAMES`, `SYSTEM_ROUTINES`, `measureFromReadings` | |
| `createApp(deps: AppDeps)` | `services` (bus required, everything else optional), `sessionToken`; optional `version`, `now`, `startedAt`, `home`, `webDistDir`, `extraOrigins`, `allowLoopbackBootstrap`, `responseValidation`, `stream`, `maxStreamsPerPrincipal`, `shutdownSignal`, `onShutdownRequest`, `remoteAddress`, `maxBodyBytes` |
| `runCli(deps: CliDeps)` | `argv`, `env`; optional `platform`, `out`, `err`, `exec`, `fetch`, `spawnDetached`, `waitForStop`, `start`, `nodePath`, `t` |
| `createDevFakes(deps?)` | optional `db`, `now`, `simulate`, `stepMs` |
| `createSettingsStore`, `DEFAULT_SETTINGS`, `createSessionToken`, `SESSION_COOKIE`, `readLatestEval`, `stopAll`, `resumeAll`, `resolveEngineOptions`, `attachFileLog` | |
| types: `PackageFactories`, the `*Handle` types, `Services`, `AvailableServices`, `Server*` service extensions | |

## Checks

- `pnpm --filter @teambot/server typecheck` checks this package without the other packages' sources.
- `pnpm --filter @teambot/server typecheck:wiring` checks `src/wiring/packages.ts` against the real packages. On this
  branch the packages are still the pre-v2 versions, so it fails until the int branches are merged. On 2026-12-09
  it passed with 0 errors against all 13 `int/<package>` worktrees, through a temporary paths mapping.

## Reused code

- The Windows service design, including the Startup-folder fallback, is ported from Hermes Agent (MIT); see
  `THIRD_PARTY_NOTICES.md`. Hermes' DNS-rebinding weakness on local endpoints is not copied.

## Notes

- Default port: `DEFAULT_ENGINE_PORT = 4848` from contracts (override with `TEAMBOT_PORT`); port 4747 (TeamBot 4) is
  never used.
- Root `pnpm-workspace.yaml` needs no change from this package:
  - `allowBuilds` (pnpm 12's replacement for `onlyBuiltDependencies`) already lists electron-winstaller, esbuild and
    onnxruntime-node.
  - All five `minimumReleaseAgeExclude` entries stay for now. They were added on 2026-12-09 at 00:06 and 00:38
    because those versions were younger than pnpm's minimum release age, and they are hours old.
  - Remove them once they have aged out. hono@5.0.0 belongs to this package; the four others belong to apps/web.

## Nog niet gedaan

- A full run with the real packages. That needs the `int/<package>` branches merged, and then `typecheck:wiring`
  and a smoke start (`pnpm --filter @teambot/server start`).
- Driver options (CLI paths) are not in `Settings` yet, so the drivers look their CLIs up on PATH. Needs a contracts
  change.
- APNs push is set up in Settings › Devices (Key ID, Team ID, bundle id in `Settings.push.apns`; the `.p8` key via
  `PUT /push/apns-key` straight into the vault, login `push-apns`; `POST /push/test` sends a test notification).
  The ids are read on every send, so no restart is needed. Web Push still has no place in `Settings` (it needs a
  contact `subject`), so `GET /devices/push-key` returns no `publicKey` unless `wireServices({ push })` gets one.
- HTTPS for phones: network access is plain HTTP on the LAN and Tailscale addresses. Outside the home network the
  phone needs Tailscale (or Tailscale Serve / an own tunnel for https). `--host 0.0.0.0` still binds every address,
  but other hosts get in only while network access is on.
- Multi-user Windows PCs: the loopback bootstrap hands the session token to any local user who can reach
  127.0.0.1. Turn it off (`allowLoopbackBootstrap: false`) and let the desktop shell read the token file instead.
- The installed service runs `node src/main.ts` from the repo; the packaged desktop build needs its own entry path.
- No rate limiting on authenticated routes; the body limit is one global value (1 MB).
