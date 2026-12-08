# @teambot/computer

Implements `ComputerService` (`packages/contracts/src/services.ts`): every agent gets its own computer,
the user logs in to a site once and permitted agents reuse that session, and an agent can (opt-in)
operate the user's own Windows PC.

## What it does

- **Agent computer = own browser (`kind: "browser-profile"`).** A dedicated Chrome/Edge (or a Chromium
  downloaded by playwright) per agent, driven by `playwright-core`, with a persistent profile in
  `TEAMBOT_HOME/computers/<agentId>/profile` and a workspace folder next to it. Headless by default, with
  a headed-Chrome user agent, `AutomationControlled` off, and a loopback DevTools URL (`cdpUrl`). Closes
  after `idleMs` without tool calls or viewers (state `sleeping`); the next tool call wakes it.
- **Live view:** `screencast(agentId)` is an async iterator of JPEG frames of the active tab (newest
  frames only; a slow viewer skips frames). Watching keeps the computer awake but never starts it.
- **Windows bugs avoided** (OMB #4572/#4660/#6454): one launch in flight per agent, no automatic
  relaunch after a crash, a 10-minute pause after 3 failed starts (a browser that dies within 30 s
  counts as a failure), no visible console windows (`windowsHide`, no shell), and the profile directory
  never changes, so a failed start can never continue on an empty profile. Permitted sessions are
  re-injected on every (re)launch, so a profile never "looks signed out".
- **Logins (vault).** `applyLogins(agentId)` puts the stored session of every permitted
  `browser-session` login into the agent's browser — cookies and localStorage of that login's sites
  only. Permitted = the login's `allowedAgentIds` **and** the agent's `access.logins` both allow it (an
  agent definition alone can never widen access); an agent the registry does not know gets nothing.
  Cookies of logins the agent may no longer use (or that were deleted from the vault) are removed from
  its profile; `<agent>/logins.json` records which logins went into the profile. A login without
  sites owns no cookies: it is never injected and the station refuses it. `exclusive` and
  `{ max: N }` logins are lent out (lease) and returned on release/idle/crash.
- **Login station.** `startLoginStation(loginId)` opens a headed browser with the same executable, user
  agent, locale and time zone as the agents, seeded with the current session, on the login's first
  site. The session is captured on every page load, every 2 s and when the window is closed; it is
  saved to the vault (`Vault.setSecret`) when the user is done (`finishLoginStation`, window closed or
  30-minute timeout) — only if it changed and contains live cookies for the login's sites. The station
  profile is deleted afterwards. OAuth/API-key logins are refused (Google goes through OAuth).
- **One writer per login.** A keyed lock: the station holds it while open; an agent's refreshed session
  is written back on release/idle only when the lock is free, the session is still logged in, and it is
  not older than the stored one. A logged-out session is never written back.
- **Session check.** `checkLogins()` judges every stored session without network (no cookies → 
  `needs-login`, only expired cookies → `expired`), optionally live (`liveSessionCheck`: opens the site
  headless and looks for a login wall). Status changes go to the vault and emit exactly one
  `login.status` event; unchanged logins stay silent. When an agent lands on a login page of a site it
  has a session for, that login is re-checked live (only with `liveSessionCheck`, at most every 10
  minutes). With a `scheduler` dep the
  job kind `computer.check-logins` is registered.
- **Host control (`kind: "host"`, `access.pc`).** Through `cua-driver` (private `serve --embedded`
  daemon on a named pipe + its `mcp` stdio proxy). `none` → refused; `view` → screenshot and
  accessibility tree only; `operate-with-approval` → every input action needs an approval from the
  `ApprovalService` (a `task` / `always-for-agent` answer is remembered), fail-closed without one;
  `full` → allowed. One agent at a time holds the PC (others queue); mouse/keyboard only after the user
  has been idle `requiredIdleMs` (Windows `GetLastInputInfo`) or said "go ahead" (`allowHost`); the
  agent's own input is not mistaken for the user, but the user touching the PC again makes the agent
  wait. The hold lapses after `holdMs`. `stopHost()` is the emergency stop (aborts and blocks for 30
  min). Host actions go to the audit log.
- **Container backend (`kind: "container"`).** Podman/Docker detection, hardened `run` arguments for a
  Linux desktop image (`trycua/cua-xfce`, noVNC on a loopback port, `--shm-size 1g`, workspace mount,
  same TZ/locale), start/stop/exec; stopped after `idleMs` without shell commands and on `close()`.
  Off unless `config.container.enabled` and a runtime answers.
- **Tools** (`tools()`; descriptions in `prompts/computer/tools/*.md`):
  `browser_navigate`, `browser_snapshot` (accessibility tree with `[ref=eN]`), `browser_click`,
  `browser_type`, `browser_screenshot`, `browser_extract`, `file_read`, `file_write` (agent workspace
  only, symlink/junction escapes refused), `shell` (inside the container when enabled — never falls back
  to the PC; otherwise PowerShell/sh in the workspace with action `system-change`, so the gate asks;
  the engine's secret environment variables (`*_KEY`, `*TOKEN*`, `*SECRET*`, `TEAMBOT_*`, ...) are
  removed, and on Windows a timeout ends the whole process tree),
  `computer_screenshot`, `computer_accessibility_tree`, `computer_click`, `computer_type`,
  `computer_key` (deferred). The agent's `sitesAllowed`/`sitesBlocked` are enforced in code (also for
  navigations started by clicks); only http(s) pages open.

## Usage

```ts
import { createComputerService } from "@teambot/computer";

const computer = createComputerService({
  events,            // EventBus (required)
  vault,             // Vault (required)
  agents,            // Pick<AgentRegistry, "get">   — access lists outside tool calls
  approvals,         // ApprovalService              — needed for pc "operate-with-approval"
  audit,             // AuditLog                     — host actions, session saves
  scheduler,         // Scheduler                    — registers "computer.check-logins"
  config: { idleMs: 10 * 60_000, container: { enabled: false } },
});
for (const t of computer.tools()) gate.register(t.descriptor, t.handler);
```

### Deps

| Dep | Type | Required | Used for |
| --- | --- | --- | --- |
| `events` | `EventBus` | yes | `login.status` |
| `vault` | `Vault` | yes | logins, session secrets (`{ storageState, savedAt, userAgent, source }`) |
| `agents` | `Pick<AgentRegistry, "get">` | no | access lists for `acquire`/`applyLogins` outside a tool call |
| `approvals` | `ApprovalService` | no | host input at `operate-with-approval` (refused without it) |
| `audit` | `AuditLog` | no | host actions, saved sessions |
| `scheduler` | `Scheduler` | no | job handler `computer.check-logins` |
| `config` | `Partial<ComputerConfig>` | no | see `src/types.ts` (home, idleMs, headless, exposeCdp, locale, timezoneId, host, container, ...) |
| `promptsDir` | `string` | no | default `<repo>/prompts/computer` |
| `launcher`, `findBrowser`, `hostDriver`, `userIdleMs`, `run`, `now`, `log` | | no | test seams; default to the real implementations |

Environment: `TEAMBOT_BROWSER_PATH` (browser override), `CUA_DRIVER_PATH` (driver override),
`TEAMBOT_SKIP_BROWSER_SMOKE=1` (skip the real-browser test). Without Chrome/Edge:
`installChromiumCommand()` gives the command that downloads playwright's Chromium (run it only from an
explicit setup step).

## Reused

See `THIRD_PARTY_NOTICES.md`: cua-driver integration and container arguments adapted from OpenMausBot
(Apache-2.0); `playwright-core` as a dependency.

## Tests

`pnpm vitest run packages/computer` — fakes for the browser, vault, approvals and cua-driver (a fake
MCP driver process); no network. `test/smoke.test.ts` starts the installed browser headless against a
loopback page (navigate, snapshot, type, click, injected login cookie, user agent, screencast) and
skips when no browser is found.

## Nog niet gedaan

- **Overnemen in de live view**: de screencast is alleen kijken; muis/toetsenbord van de gebruiker
  doorsturen naar de agent-browser of het inlogstation (via CDP `Input.*`) is nog niet gebouwd. Het
  inlogstation is daarom een zichtbaar venster op de pc zelf; inloggen vanaf de telefoon kan nog niet.
- **Container-backend niet echt gedraaid**: er staat geen WSL2/Podman op deze pc. Detectie, argumenten en
  de levenscyclus zijn alleen met een nep-runner getest. De browser-tools draaien ook in containermodus in
  de browser op de pc (nog geen Chromium/CDP in de container), en de image-keuze/-versie is niet vastgepind.
- **cua-driver niet echt gedraaid**: niet geïnstalleerd op deze pc. Commando's en het MCP-protocol zijn
  getest met een nep-driver; de echte argumentnamen van de driver-tools (bv. `get_window_state`,
  `press_key`, `hotkey`) worden doorgegeven zoals de agent ze meegeeft en zijn niet tegen 0.63 geverifieerd.
- **Zichtbaar lampje en stop-sneltoets** horen in apps/desktop: deze package levert `hostState()` en
  `stopHost()`, maar tekent zelf niets en registreert geen sneltoets. Ook herstelpunt vóór systeemwijzigingen
  en schermopnames van elke host-actie (alleen het auditlog) zijn niet gedaan.
- **Idle-detectie** werkt alleen als de engine in de sessie van de gebruiker draait (niet als Windows-service
  in sessie 0); daarbuiten geldt "gebruiker is aanwezig" tot `allowHost()`.
- **Client hints**: de user agent is die van headed Chrome, maar `navigator.userAgentData` in headless
  modus kan nog "HeadlessChrome" melden. Zet `headless: false` voor sites die daarop letten.
- **Achtergebleven Chrome-processen** (na een crash van de engine) worden niet opgeruimd; een vergrendeld
  profiel leidt na 3 pogingen tot een pauze met een duidelijke fout in plaats van een lus.
- **Wachtwoord + 2FA uit de kluis invullen** zonder dat de agent ze ziet, en `request_sign_in`-achtige
  kaarten voor CAPTCHA/passkeys zijn niet gebouwd.
- **Live sessie-check** is een heuristiek (inlogpad of zichtbaar wachtwoordveld) en staat standaard uit.
- Geen eigen `computer.*`-events: het dashboard moet `sessions()` opvragen (zie contract-voorstellen).
