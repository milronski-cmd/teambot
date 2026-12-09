# Third-party notices — @teambot/computer

## OpenMausBot (Apache-2.0)

Copyright Milind Soni and OpenMausBot contributors. Licensed under the Apache License, Version 2.0
(https://www.apache.org/licenses/LICENSE-2.0). Nothing was copied from `enterprise/`.

| Our file | Adapted from | What |
| --- | --- | --- |
| `src/host/cua.ts` | `electron/cua.mjs`, `electron/cua-linux-runtime.cjs` | cua-driver discovery on Windows, the private `serve --embedded` daemon + `mcp --embedded --socket` proxy pairing, driver environment (telemetry/update off, parent-liveness stdin) |
| `src/host/driver.ts` | `electron/cua-linux-runtime.cjs` | spawning the private daemon (stdin kept open for parent liveness, no shell, hidden window) next to its MCP proxy |
| `src/container/runtime.ts` | `server/container-computer.ts` | container run arguments (podman keep-id, loopback-only noVNC port, private IPC/cgroup namespaces, no-new-privileges, labels), Podman-first runtime order on Windows, digest-based container names, the digest-pinned `trycua/xfce-cua` image |
| `src/host/args.ts` | `electron/lent-screen-tools.mjs` | argument names and types of the cua-driver 0.63.3 tools (`get_window_state`, `click`, `type_text`, `press_key`, `hotkey`), `get_desktop_state` for screen capture |

Ideas only (no code): the reviewed driver tool split of `server/computer-tool-list.ts`, the start-up
budget of `server/drivers/chat-host-computer.ts`, and the identity rules of `docs/browser-packaging.md`
(no "HeadlessChrome", `AutomationControlled` off).

## Hermes Agent (MIT)

No code ported. The browser tool set (navigate / snapshot with element refs / click / type) follows the
same design as Hermes' `tools/browser_*.py`.

## playwright-core (Apache-2.0)

Used as a dependency (not copied): Copyright Microsoft Corporation.
