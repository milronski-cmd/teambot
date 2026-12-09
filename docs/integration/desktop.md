# apps/desktop (Electron shell) - integration v2

## Change for contracts v2
- Take `DEFAULT_ENGINE_PORT` (8790), `ENGINE_TASK_NAME`, `WAKE_TASK_NAME`, `SESSION_COOKIE`, `ENV`, `StartEngine`,
  `EngineStartOptions`, `EngineStartResult` from contracts; delete the local copies and markers.
- PC-control indicator: driven by `host.control` events (shows `waiting-for-idle` and the queue). Delete the
  inference from `computer_*` tool calls.
- Stop hotkey -> POST /host/stop; kill switch menu item -> POST /stop-all (`StopAllResult`), resume -> /resume-all.
- Presence: POST /presence at least every 60 s with `{ idleSeconds, locked }` (powerMonitor idle time, lock/unlock
  events). Host input tools refuse to run without it, so this is the safety net, not a nicety.
- Quit -> POST /system/shutdown, then wait for the utility process to exit.
- SSE with `types=` (no run.text/run.reasoning in the shell).
- Packaging: extraResources `apps/web/dist`, `prompts/`, `templates/`, `skills/`; pass the resources root as
  `TEAMBOT_RESOURCES_DIR` and the web build as `TEAMBOT_WEB_DIST`.

## Finish in-package
- Batch engine log writes (no sync stat+append per chunk on the main thread).
- Rebuild the tray menu and window `lang` on a language switch.
- Ignore snapshot data older than the last SSE seq on reconnect.
- Add `setPermissionCheckHandler` next to the request handler.
