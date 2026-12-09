# @teambot/computer

Implements `ComputerService` (`packages/contracts/src/services.ts`, contracts v2): every agent gets its own
computer, the user logs in to a site once and permitted agents reuse that session, and an agent can (opt-in)
operate the user's own Windows PC.

## What it does

- **Agent computer = own browser (`kind: "browser-profile"`).** A dedicated Chrome/Edge (or a Chromium
  downloaded by playwright) per agent, driven by `playwright-core`, with a persistent profile in
  `TEAMBOT_HOME/computers/<agentId>/profile` and a workspace folder next to it. Headless by default, with
  a headed-Chrome user agent (client hints report Chrome, never "HeadlessChrome"), `AutomationControlled`
  off, and a loopback DevTools URL (`cdpUrl`). Closes after `idleMs` without tool calls or viewers (state
  `sleeping`); the next tool call wakes it. Every state change is published as `computer.session`.
- **Registry is the source of truth.** With `agents`, an agent the registry does not know gets no computer:
  `acquire`, `applyLogins` and `screencast` throw `ServiceError("unknown-agent", 404)` and create no record.
- **Live view:** `screencast(agentId, signal?)` and `stationScreencast(loginId, signal?)` are async iterables
  of contract `Frame`s (JPEG of the active tab, newest frames only; a slow viewer skips frames). Aborting the
  signal ends the stream. Watching keeps the computer awake but never starts it. `viewUrl` values follow
  `LiveRoutes`: `/api/v1/computers/<agentId>/live` and `/api/v1/logins/<id>/station/live` (the server serves
  them as MJPEG from these iterables).
- **Windows bugs avoided** (OMB #4572/#4660/#6454): one launch in flight per agent, no automatic
  relaunch after a crash, a 10-minute pause after 3 failed starts (a browser that dies within 30 s
  counts as a failure), no visible console windows (`windowsHide`, no shell), and the profile directory
  never changes. Before every launch, browsers that a crashed engine left on that exact profile are ended
  (only when the profile is locked, and only processes whose `--user-data-dir` is that profile, with their
  process tree), so a locked profile does not block the agent. Permitted sessions are re-injected on every
  (re)launch.
- **Logins (vault).** `applyLogins(agentId)` puts the stored session of every permitted `browser-session`
  login into the agent's browser: cookies and localStorage of that login's sites only. Permitted =
  `loginUsableBy` from contracts (the login lists the agent **or** the agent's `access.logins` lists the
  login). Logins without `sites` are skipped (they own no cookies; the station refuses them). Cookies of
  logins the agent may no longer use (or that were deleted from the vault) are removed from its profile;
  `<agent>/logins.json` records which logins went into the profile. `exclusive` and `{ max: N }` logins are
  lent out (lease) and returned on release/idle/crash.
- **Login station.** `startLoginStation(loginId)` opens a headed browser with the same executable, user
  agent, locale and time zone as the agents, seeded with the current session, on the login's first site.
  The session is captured on every page load, every 2 s and when the window is closed; it is saved to the
  vault when the user is done (`finishLoginStation` → `{ saved, status }`, window closed or 30-minute
  timeout), only if it changed and contains live cookies for the login's sites. `cancelLoginStation` closes
  without saving. The station profile is deleted afterwards. Publishes `login.station` with `open`
  (+ `viewUrl`), `saved`, `cancelled` or `failed` (+ `status`; `failed` also when the browser could not
  start). Errors are `ServiceError`s: unknown login 404, OAuth/API-key login or login without sites 400.
- **One writer per login.** A keyed lock: the station holds it while open; an agent's refreshed session is
  written back on release/idle only when the lock is free, the session is still logged in, and it is not
  older than the stored one. Audit actor: `agent:<id>` for a write-back, `user` for the station.
- **Session check.** `checkLogins({ live?, signal? })` judges every stored session without network
  (no cookies → `needs-login`, only expired cookies → `expired`). A login with `checkUrl` +
  `loggedInSelector` is always checked live: the check page (only when it is on one of the login's sites)
  is opened headless with the session, and the selector must become visible (otherwise `expired`; a page
  that does not load keeps the status). Other logins are checked live only with `liveSessionCheck`, by the
  login-wall heuristic. Status changes go to the vault and emit exactly one `login.status` event. When an
  agent lands on a login page of a site it has a session for, that login is re-checked (same rule, at most
  every 10 minutes). One live check per login at a time.
- **System job.** With a `scheduler`, the package registers the handler for `JOB_KIND.loginsCheck`
  (`computer.check-logins`): it runs `checkLogins` (stopping between logins when the job is aborted) and
  returns a `RoutineResult` (`nothing` when no status changed; `needsYou` + a summary in `config.language`
  when a login needs the user). The composition root registers the daily system job and its routine.
- **Host control (`kind: "host"`, `access.pc`).** Through `cua-driver` (private `serve --embedded` daemon on
  a named pipe + its `mcp` stdio proxy, started without the engine's secret environment variables).
  `none` → refused; `view` → screenshot and accessibility tree only; `operate-with-approval` → every input
  action needs an approval (a `task` / `always-for-agent` answer is remembered; when the gate already passed
  `ctx.approvalId` it is not asked again; an identical repeated call reuses the open approval instead of
  asking twice; a wait longer than `host.approvalWaitMs` returns "still open, call again later"), fail-closed
  without an `ApprovalService`; `full` → allowed.
  - Mouse and keyboard need **presence**: a `reportPresence` from the desktop shell (indicator and stop
    hotkey up) in the last 90 s, and the PC not locked; otherwise the input tools refuse before anything
    queues. Screenshots and the accessibility tree do not need it.
  - One agent at a time holds the PC; the others queue. Input only after the user has been idle
    `requiredIdleMs` or said "go ahead" (`allowHost(ms?)`). The idle time is the presence report counted on
    from its time; when the engine runs in the user's Windows session, a persistent helper
    (`GetLastInputInfo`, compiled once and asked per poll) gives the exact value and the smaller of the two
    wins, so a user who came back after the last report is never missed. The agent's own input is not
    mistaken for the user. The hold lapses after `holdMs`.
  - `hostState()`, `allowHost()`, `stopHost()` return the contract `HostControl` (`agentId`, `state`,
    `since`, `queue`, `stoppedUntil`); every change is published once as `host.control`, and the holder
    appears as a `computer.session` of kind `host` (state `stopped` when it lets go). `stopHost()` is the
    emergency stop: aborts and blocks host work for 30 minutes (or until `allowHost`).
  - Only the driver's own arguments reach it (strict schemas per tool, cua-driver 0.63.3 names: pid,
    window_id, element_token, x/y, ...): nothing that names a path, command or port. Every action is
    audited as `agent:<id>` / `host.<driver tool>` with runId, taskId, approvalId and the arguments;
    `computer_type` stores only the text length.
- **Container backend (`kind: "container"`).** Podman/Docker detection, hardened `run` arguments for a
  Linux desktop image pinned by digest (`docker.io/trycua/xfce-cua@sha256:274e...`, noVNC on a loopback
  port, `--shm-size 1g`, workspace mount, same TZ/locale), start/stop/exec; stopped after `idleMs` without
  shell commands and on `close()`. The VNC password is generated per agent, kept in
  `<agent>/container.json`, and passed only through a short-lived `--env-file` (mode 0600, removed right
  after `run`): never in the command line or in `viewUrl`. Off unless `config.container.enabled` and a
  runtime answers.
- **Tools** (`tools()`; descriptions in `prompts/computer/tools/*.md`):
  `browser_navigate`, `browser_snapshot` (accessibility tree with `[ref=eN]`), `browser_click`,
  `browser_type`, `browser_screenshot`, `browser_extract`, `file_read`, `file_write` (agent workspace only,
  symlink/junction escapes refused), `shell` (inside the container when enabled, never falling back to the
  PC; otherwise PowerShell/sh in the workspace with action `system-change`, so the gate asks; the engine's
  secret environment variables are removed, and on Windows a timeout ends the whole process tree),
  `computer_screenshot`, `computer_accessibility_tree`, `computer_click`, `computer_type`, `computer_key`
  (deferred). Screenshots go to `<workspace>/screenshots`, of which only the newest
  `files.keepScreenshots` (default 50) are kept. Tools that can wait longer than the gate's default 120 s
  carry their own `timeoutMs` (shell: 31 min; host tools: the idle wait plus the approval wait). The agent's
  `sitesAllowed`/`sitesBlocked` are enforced in code; for navigations a page starts itself (clicks,
  redirects) a request route is installed only while the agent has such lists (routing turns off the HTTP
  cache). Only http(s) pages open.

## Usage

```ts
import { createComputerService, createPlaywrightLauncher } from "@teambot/computer";

const computer = createComputerService({
  events,            // EventBus (required)
  vault,             // Vault (required)
  agents,            // AgentRegistry (get)        - the source of truth for agents and their access
  approvals,         // ApprovalService            - needed for pc "operate-with-approval"
  audit,             // AuditLog                   - host actions, session saves
  scheduler,         // Scheduler                  - registers the "computer.check-logins" handler
  launcher: createPlaywrightLauncher(),
  now,               // Clock
  config: { idleMs: 10 * 60_000, language: "nl", container: { enabled: false } },
});
for (const t of computer.tools()) gate.register(t.descriptor, t.handler, t);
// POST /presence           -> computer.reportPresence(p)
// GET /host, /host/allow   -> computer.hostState(), computer.allowHost(ms)
// stop-all                 -> computer.stopHost(); shutdown -> computer.close()
```

### Deps

| Dep | Type | Required | Used for |
| --- | --- | --- | --- |
| `events` | `EventBus` | yes | `computer.session`, `host.control`, `login.station`, `login.status` |
| `vault` | `Vault` | yes | logins, session secrets (`{ storageState, savedAt, userAgent, source }`) |
| `agents` | `Pick<AgentRegistry, "get">` | no | which agents exist and their access (404 for unknown agents) |
| `approvals` | `Pick<ApprovalService, "request" \| "waitFor" \| "get">` | no | host input at `operate-with-approval` (refused without it) |
| `audit` | `Pick<AuditLog, "append">` | no | host actions, saved sessions |
| `scheduler` | `Pick<Scheduler, "registerHandler">` | no | handler for `computer.check-logins` |
| `now` | `Clock` | no | stored times (`lastCheckedAt`, `savedAt`, session and host timestamps) |
| `config` | `Partial<ComputerConfig>` | no | see `src/types.ts` (home, browserPath, idleMs, headless, language, host, container, files, ...) |
| `promptsDir` | `string` | no | default `<repo>/prompts/computer` |
| `launcher`, `findBrowser`, `hostDriver`, `idleProbe`, `processes`, `run`, `log` | | no | seams; default to the real implementations (`idleProbe: null` turns the local idle helper off) |

Environment: `CUA_DRIVER_PATH` (driver override), `TEAMBOT_SKIP_BROWSER_SMOKE=1` (skip the real-browser
test). The browser override is `config.browserPath`. Without Chrome/Edge: `installChromiumCommand()` gives
the command that downloads playwright's Chromium (run it only from an explicit setup step); spawn it with its `env`,
which inside Electron holds `ELECTRON_RUN_AS_NODE=1` (without it TeamBot.exe would start the app again).

## Reused

See `THIRD_PARTY_NOTICES.md`: cua-driver integration, the host tools' argument schemas, the container
arguments and the pinned image adapted from OpenMausBot (Apache-2.0); `playwright-core` as a dependency.

## Tests

`pnpm vitest run packages/computer`: fakes for the browser, vault, approvals, scheduler and cua-driver (a
fake MCP driver process and a fake idle helper); no network. On Windows two tests use the real OS: the
compiled idle helper, and ending a process that holds a profile lock. `test/smoke.test.ts` starts the
installed browser headless against a loopback page (navigate, snapshot, type, click, injected login cookie,
user agent and client hints, screencast with abort); all other traffic goes to a dead proxy, so it never
reaches the network. It skips when no browser is found.

## Nog niet gedaan

- **Andere packages:** de routes (`LiveRoutes` als MJPEG, station finish/cancel, GET /host, POST
  /host/allow, /host/stop, POST /presence) en het systeemjob-schema voor `computer.check-logins` horen in
  apps/server en de compositie-root; het lampje, de stop-sneltoets en de aanwezigheidsmelding
  (`reportPresence` elke ≤ 60 s) in apps/desktop; de live view en het inlogstation-scherm in apps/web.
  Zonder de aanwezigheidsmelding weigeren de muis/toetsenbord-tools altijd (zo bedoeld).
- **Overnemen in de live view**: de screencast is alleen kijken; muis/toetsenbord van de gebruiker
  doorsturen naar de agent-browser of het inlogstation (CDP `Input.*`) is niet gebouwd, en er is geen
  contract voor (alleen een kijk-route). Het inlogstation is daarom een zichtbaar venster op de pc zelf.
- **Container-backend niet echt gedraaid**: er staat geen WSL2/Podman op deze pc. Detectie, argumenten,
  het env-bestand en de levenscyclus zijn alleen met een nep-runner getest; `--env-file` met een
  Podman-machine op afstand is niet geverifieerd. De browser-tools draaien ook in containermodus in de
  browser op de pc (nog geen Chromium/CDP in de container), en de noVNC-desktop van de container wordt niet
  door de server doorgegeven (alleen de screencast van de browser).
- **cua-driver niet echt gedraaid**: niet geïnstalleerd op deze pc. De argumentnamen komen uit de
  schema's van cua-driver 0.63.3 (via OpenMausBot) en zijn getest met een nep-driver, niet tegen de echte.
- **Herstelpunt vóór systeemwijzigingen en schermopnames** van elke host-actie: niet gedaan (alleen het
  auditlog).
- **Wachtwoord + 2FA uit de kluis invullen** zonder dat de agent ze ziet, en kaarten voor CAPTCHA/passkeys
  zijn niet gebouwd.
- **Chromium automatisch downloaden**: alleen `installChromiumCommand()`; de setup-stap die het uitvoert
  hoort in de installer/desktop-app.
