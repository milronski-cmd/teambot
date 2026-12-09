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
The installed app carries npm packages in three ways: bundled by esbuild into `dist/main.mjs`, `dist/engine-host.mjs`
and `dist/server.mjs`, copied as files into `resources/node_modules` (playwright-core, sqlite-vec,
@huggingface/transformers with onnxruntime-node), and bundled by Vite into the dashboard (`resources/web`).
`scripts/bundle.ts` lists every one of them with its licence and its own licence and notice files in
`resources/licenses/THIRD_PARTY_LICENSES.txt` (`src/licenses.ts`), together with the THIRD_PARTY_NOTICES.md of each
TeamBot package, and stops the pack when a package's licence is missing, unknown or one we cannot ship. Electron and
Chromium ship their own `LICENSE.electron.txt` and `LICENSES.chromium.html` next to `TeamBot.exe`. sharp (pulled in
by transformers.js for image input, with LGPL-3.0 libraries in its prebuilt libvips) is not shipped: a stub takes its
place (`ENGINE_STUBS` in `src/packaging.ts`).
