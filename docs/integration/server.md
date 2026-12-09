# apps/server (composition root, HTTP API) - integration v2

## Change for contracts v2
- Serve every route in `Api` and the streams in `LiveRoutes`, with `params` validated and `auth`:
  - `"local"` = only the local session (Bearer or `SESSION_COOKIE`), never a device token. Agents, teams, logins,
    providers, settings, MCP servers, skill install, pairing codes, presence and shutdown are local-only now: a phone
    can no longer raise an agent's autonomy or policy.
  - `"public"` = health, pair, session (loopback only) and hooks (routine token).
- Map errors with `errorStatus(err)`; body `{ error: code, message }`.
- `startEngine` per `StartEngine` / `EngineStartOptions` / `EngineStartResult` (system.ts), exported from the
  package entry: host (not hostname), `resourcesDir` (not templatesDir; prompts/, templates/, skills/ under it),
  `signal`, `launchedBy`. Default port `DEFAULT_ENGINE_PORT` (4848, was 18420). Honour `ENV`.
- Kill switch POST /stop-all -> `StopAllResult`, in this order: `gate.stopAll()`, `computer.stopHost()`,
  `scheduler.stop({ abort: true })`, pause open tasks, stop runs, release computers. Pausing before stopping keeps
  the orchestrator from re-planning a stopped run. POST /resume-all: `gate.resumeAll()`, `scheduler.start()`.
- POST /system/shutdown, POST /presence (`notifier.reportPresence` + `computer.reportPresence`, returns `where`),
  GET /evals/latest (newest `TEAMBOT_HOME/evals/reports/*.json`, mapped to `EvalSummary`).
- Delete `event-index.ts`: runs from `runtime.get/list`, the run trace from `bus.forRun`, decisions from
  `council.records`. The `?types=` filter and `access_token` for SSE and MJPEG live views.
- Provider keys: PUT /providers/:id/key writes the vault login `providerLoginId(id)` with `{ apiKey }`;
  `Settings.providers[].hasKey` is derived from the vault on read. PUT /logins/:id/secret writes any login secret.
- Settings changes: `gateway.configure(settings.channels)`; routing and providers are read by the ModelGateway
  through getters, so no restart.
- Wire the real packages per `WIRING.md`; export the wiring function so evals uses the same composition. Update
  `dev-fakes.ts` to v2 (it is the demo backend, keep it honest).
- Call `gateway.start()` in startEngine (it was only stopped).

## Finish in-package
- CORS: only the engine's own origin plus configured dev origins (not every loopback port).
- Root `pnpm-workspace.yaml`: `allowBuilds`/`onlyBuiltDependencies` for electron-winstaller, esbuild and
  onnxruntime-node; decide on the four `minimumReleaseAgeExclude` entries (keep only those still needed).
