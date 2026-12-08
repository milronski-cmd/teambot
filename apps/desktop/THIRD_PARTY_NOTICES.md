# Third-party notices — @teambot/desktop

## OpenMausBot (Apache-2.0)
Copyright Milind Soni and OpenMausBot contributors. Licensed under the Apache License, Version 2.0
(https://www.apache.org/licenses/LICENSE-2.0). Adapted files carry a header naming their source:

| Our file | Adapted from | What was taken |
|---|---|---|
| `src/engine/supervisor.ts` | `electron/server-supervisor.mjs` | One owned engine child, retry budget with delays, stable-uptime reset, late exits of a failed start never trigger a restart |
| `src/autostart.ts` | `electron/open-at-login.mjs` | Windows login item with a hidden-start argument, checked with the same `args` (Electron compares them) |
| `src/single-instance.ts` | `electron/single-instance.mjs` | Single-instance lock that hands a second launch to the first |
| `electron-builder.yml` | `electron-builder.yml` | Per-user one-click NSIS installer, no publisherName without signing |

Left out on purpose: their auto-updater (OpenMausBot #4353, #6532), cloud/companion/Composio/Boat code, telemetry,
the GUID tray identity (fails when the executable path changes between dev and installed builds).

## Bundled at packaging time
The installed app bundles (esbuild) the TeamBot workspace packages and their npm dependencies (e.g. zod, MIT;
hono, MIT). esbuild writes their licence comments to `dist/*.LEGAL.txt` next to the bundles.
