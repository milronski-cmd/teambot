# computer (createComputerService) - integration v2

## Change for contracts v2
- `ComputerService` contract methods: `screencast`, `stationScreencast` (Frame from contracts), `finishLoginStation`,
  `cancelLoginStation`, `hostState`, `allowHost(ms?)`, `stopHost`, `reportPresence(p)`. `checkLogins` runs as the
  system job `computer.check-logins`; `workspace` and `close` stay on `ComputerServiceExt`.
- Login access: use `loginUsableBy` from contracts (OR: login lists the agent OR the agent lists the login).
- `HostControl` with `queue` and `stoppedUntil`; publish `host.control` on every change, `computer.session` on
  session state changes, `login.station` (open, saved, cancelled, failed).
- Host input tools refuse to run without a presence report from the last 90 s (desktop shell = indicator and stop
  hotkey up); presence also gives the user-idle signal (replaces the PowerShell idle probe when present).
- `ToolContext.approvalId` set: do not ask a second time at pc `operate-with-approval`.
- Live session check uses `Login.checkUrl` + `loggedInSelector` when set; heuristic only as fallback.
- `viewUrl` values follow `LiveRoutes` (`/api/v1/computers/<agentId>/live`, `/api/v1/logins/<id>/station/live`).
- `applyLogins` skips browser-session logins without `sites`.
- `screencast(agentId)` for an unknown agent: ServiceError 404 (consult the registry), no in-memory record.

## Finish in-package
- Screenshots: keep the last N per agent workspace (delete older ones).
- Kill orphaned Chrome processes of agent profiles at start (profile lock + process tree).
- Never put the VNC password in `viewUrl` or in `-e` args; pass it through a file or the vault.
- Audit `computer_type` without the typed text (length only).
- Compile the idle probe once, not every poll.
