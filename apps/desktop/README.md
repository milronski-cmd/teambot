# @teambot/desktop — Electron-schil

Het scherm op de Engine (plan 2.1, 2.2 en 8.6). De schil start de Engine in een Electron `utilityProcess`, laadt het
dashboard dat de Engine serveert, en blijft in het systeemvak draaien als je het venster sluit: agents werken door.

Wat werkt (en getest is):

- **Engine in een utilityProcess** (`src/engine-host.ts` + `src/engine/host.ts`): een kleine adapter importeert
  `@teambot/server` (of `TEAMBOT_ENGINE_MODULE`) en roept `startEngine` / `start` / `main` / `default` aan met
  `{ home, host, port, webDistDir?, resourcesDir?, version?, signal, launchedBy: "desktop" }`. Stoppen gaat via een
  bericht `{ type: "engine.stop" }` → `handle.close()`; daarna een harde kill na een time-out.
- **Supervisor** (`src/engine/supervisor.ts`): wacht op `GET /api/v1/health`, herstart met oplopende pauzes, en
  eindigt in `failed` met de echte reden in plaats van te crashen (OMB #8592: de app mag nooit sterven bij het
  starten). Draait er al een Engine (de Geplande taak van apps/server), dan koppelt de schil daaraan en forkt niets.
- **Live events** (`src/engine/events.ts`): SSE over `fetch` met `Authorization: Bearer`, hervatten met `?since=`,
  token opnieuw ophalen na 401 (elke Engine-start maakt een nieuw token). De schil abonneert zich alleen op wat zij
  nodig heeft; `run.text`/`run.reasoning` (één event per token) worden direct weggegooid.
- **Systeemvak** (`src/ui/tray.ts`): kleur per toestand (uit, rustig, aan het werk, wacht op jou, bedient je pc,
  fout), één statusregel, menu met dashboard, alle agents stoppen, Engine herstarten, starten bij aanmelden,
  logboekmap en afsluiten. Hertekent alleen bij zichtbare verandering (max. 2× per seconde).
- **Stopsneltoets** (`src/hotkey/*`), standaard `Ctrl+Alt+Pause` (`Settings.pcAccessHotkey`, wordt bij verbinden
  uit de instellingen gelezen). Electrons `globalShortcut` kent de Pause-toets niet ("conversion failure"), daarom
  registreert een klein PowerShell-hulpje (`resources/win-hotkey.ps1`) de toets met `RegisterHotKey`, voor zowel
  `VK_PAUSE` als `VK_CANCEL` (Ctrl+Pause komt als Ctrl+Break binnen). Het hulpje stopt vanzelf als de schil stopt.
  Andere toetsen lopen via `globalShortcut`. Lukt registreren niet, dan zegt de schil dat (melding + menuregel, in
  het Nederlands of Engels). Stopt het hulpje later vanzelf, dan registreert de schil de toets één keer stil opnieuw;
  gaat het binnen 5 minuten weer mis, dan krijg je een melding.
- **Alles stoppen** (`src/stop-all.ts`): `POST /api/v1/stop-all`; antwoordt een eigen Engine niet binnen 4 s, dan
  wordt dat proces hard gestopt en **niet** automatisch herstart (anders zouden duurzame jobs weer doorlopen).
- **Lampje "agent bedient je pc"** (`src/pc-control.ts`, `src/ui/indicator.ts`): een smalle rode balk bovenaan het
  scherm met Stop-knop, zolang een agent je eigen scherm gebruikt. Gestuurd door events: `computer_*`-toolcalls
  (lezen = "kijkt mee", de rest = "bedient"), eindigt met de run, bij een niet-werkende agentstatus of na 20 s zonder
  calls; het voorgestelde event `host.control` gaat voor. De balk is ondoorzichtig, kan geen focus krijgen
  (`showInactive`, `focusable: false`), heeft geen JavaScript, en de Stop-knop is een link die de schil onderschept.
- **Meldingen** (`src/notifications.ts`): Windows-meldingen alleen voor `notification`-events met reden
  `needs-you` (en `important-change` met prioriteit high/urgent). Niet als het dashboard vooraan staat (behalve
  urgent), dubbele events één keer, en een golf wordt na 3 meldingen één samenvatting per minuut.
- **Eén instantie**, venster sluiten = verbergen, tweede start toont het venster.
- **Starten bij aanmelden** (`src/autostart.ts`): de geïnstalleerde app zet zichzelf (verborgen, `--hidden`) bij
  aanmelden, ook als de Engine een eigen Geplande taak heeft: sneltoets en lampje zitten in de schil. Met die taak
  wacht de schil tot 60 s op die Engine voordat hij er zelf een start. Uit te zetten in het menu.
- **Installer** (`electron-builder.yml`): per gebruiker, one-click NSIS, geen admin, naast een bestaande TeamBot 4
  (eigen appId `app.teambot.v5`, map `%LOCALAPPDATA%\Programs\teambot-5`, snelkoppeling "TeamBot 5").
  `pnpm --filter @teambot/desktop pack` (map) en `dist` (setup.exe) werken; de setup is 122 MB en niet ondertekend.

Venster: `sandbox`, `contextIsolation`, geen preload, geen `webview`; alleen de Engine-origin blijft in het venster,
http(s)-links gaan naar de browser, andere schema's nergens heen. Rechten (camera, microfoon, …) worden geweigerd
behalve klembord-schrijven en volledig scherm. Logboek: `<TEAMBOT_HOME>/logs/desktop.log` en `engine.log`, tokens
worden gemaskeerd. Chromium-profiel: `<TEAMBOT_HOME>/desktop`. Voorkeuren: `<TEAMBOT_HOME>/desktop.json`.

Muisgehapper (OMB #7359): de schil doet geen werk per token (deltas worden genegeerd), werkt het systeemvak hooguit
2× per seconde bij, gebruikt geen transparante of "acrylic" vensters en geen taakbalk-voortgang. Het dashboard zelf
(apps/web) moet streamende tekst ook gebundeld tekenen (bijv. per animatieframe).

## Starten

```
pnpm --filter @teambot/desktop start            # Electron op de .ts-bronnen (Node 24 in Electron 45 stript types)
pnpm --filter @teambot/desktop smoke            # echte Electron + nep-Engine: lampje, Stop-knop, sneltoets
TEAMBOT_SMOKE_KEYS=1 pnpm --filter @teambot/desktop smoke   # ook een echte Ctrl+Alt+Pause (synthetisch) sturen
pnpm --filter @teambot/desktop pack             # bundel (esbuild) + electron-builder --dir
pnpm --filter @teambot/desktop dist             # bundel + NSIS-setup: apps/desktop/release/TeamBot-Setup-<versie>.exe
```

Omgevingsvariabelen: `TEAMBOT_HOME`, `TEAMBOT_PORT` (standaard 8790), `TEAMBOT_ENGINE_MODULE`,
`TEAMBOT_ENGINE_TASK` (standaard `\TeamBot\Engine`), `TEAMBOT_DESKTOP_AUTOSTART=0` (aanmeld-item niet aanraken;
voor tests en draagbaar gebruik). De Engine krijgt `TEAMBOT_HOME`, `TEAMBOT_PORT`, `TEAMBOT_HOST`,
`TEAMBOT_VERSION`, `TEAMBOT_LAUNCHED_BY=desktop` en, geïnstalleerd, `TEAMBOT_WEB_DIST` en `TEAMBOT_RESOURCES_DIR`.

Waarom een bundel bij inpakken: Node stript geen types in bestanden onder `node_modules`, en daar staan de
workspace-pakketten in `app.asar`. `scripts/bundle.ts` maakt daarom `dist/main.mjs`, `dist/engine-host.mjs` en
`dist/server.mjs`; in ontwikkeling draait alles direct op de `.ts`-bestanden.

## Factories en deps (`src/index.ts`)

Elke factory krijgt één deps-object. De schil praat met de Engine alleen over HTTP/SSE (de contract-API), dus geen
`EventBus`/`Db` in-process.

| Factory | Deps (verplicht · optioneel) |
|---|---|
| `createDesktopApp` | `config, t, log, client: EngineClient, supervisor: EngineSupervisor, prefs, autostart, notify, createTray, createWindow, createIndicator, createHotkey, openLogs, exit` · `setLocale, createEventStream, pcTracker, statusModel, serviceWaitMs` |
| `createEngineSupervisor` | `client` (health), `fork` (geeft een `EngineChild`, in main.ts `utilityProcess.fork`) · `log, attachExisting, externalWaitMs, bootTimeoutMs, healthPollMs, retryDelaysMs, stableUptimeMs, stopTimeoutMs, now, sleep` |
| `createEngineClient` | `baseUrl` · `home` (terugval `<home>/session-token`), `fetch, timeoutMs, readTokenFile` |
| `createEventStream` | `baseUrl, token, invalidateToken, onEvent` · `onConnected, onDisconnected, types, fetch, log, backoffMs, sleep` |
| `runEngineHost` | `port` (parentPort), `env, importModule, exit` · `stopTimeoutMs` |
| `createStatusModel` | `t` · `debounceMs, setTimer, clearTimer` |
| `createPcControlTracker` | · `holdMs, now, setTimer, clearTimer` |
| `createNeedsYouNotifier` | `show, t` · `isDashboardFocused, maxPerWindow, windowMs, now, setTimer` |
| `createStopAll` | `client` (stopAll), `supervisor` (kill, owns), `notify, t` · `onStopped, log, timeoutMs` |
| `createStopHotkey` | `globalShortcut, onPress` · `win32, onChange, log, debounceMs, now` |
| `createWin32HotkeyHelper` | `spawn, scriptPath, parentPid, bindings, onHotkey` · `onExit, log, readyTimeoutMs, powershell` |
| `createTrayController` | `createTray, buildMenu, imageFromPng, t, actions` · `addRepresentation, openAtLogin` |
| `createPcControlIndicator` | `createWindow, workArea, t, lang, onStop, hotkeyLabel, agentName` |
| `createMainWindowController` | `createWindow, openExternal, baseUrl, t, lang, isQuitting, onRetry` · `prepareSession, onHiddenToTray, onHide, icon` |
| `createAutostart` | `app, prefs, platform, taskInstalled` · `manage` |
| `claimSingleInstance` | `app, onSecondInstance` |

`src/main.ts` is de enige plek die `electron` echt importeert en alles aan elkaar knoopt.

## Hergebruikt

Uit OpenMausBot (Apache-2.0, zie `THIRD_PARTY_NOTICES.md`): supervisor-logica, aanmeld-item met verborgen-start-
argument, single-instance, opzet van `electron-builder.yml`. Niet overgenomen: hun auto-updater (OMB #4353/#6532),
de GUID-identiteit van het tray-icoon (faalt als het exe-pad tussen dev en installatie verschilt), cloud/Composio/
telemetrie. Geen code uit Bloks of OpenBot. De schil heeft geen prompts (geen modelaanroepen), dus geen
`prompts/desktop/`.

## Tests

`pnpm vitest run apps/desktop`: 86 tests, zonder netwerk (alleen loopback naar een nep-Engine in de test), met een
tijdelijke `TEAMBOT_HOME`. Op Windows registreert één test echt een obscure sneltoets (Ctrl+Alt+Shift+F23) via
`RegisterHotKey` en geeft hem meteen weer vrij. "Niets doen is goed"-gevallen: agents die alleen browser-/shell-/
MCP-tools gebruiken geven geen lampje; samenvattingen, info en gewone wijzigingen geven geen melding.

## Ondertekenen en updates

De setup is **niet ondertekend**: SmartScreen toont "onbekende uitgever" (zoals bij OMB). Volgende stap: een
code-signing-certificaat (bij voorkeur Azure Trusted Signing) in `win.azureSignOptions`. Zet nooit `publisherName`
zonder echte ondertekening, en houd daarna het certificaat-onderwerp stabiel. Er is bewust **geen auto-updater**:
een nieuwe versie is een nieuwe setup (de per-gebruiker-NSIS sluit de draaiende app en vervangt hem; gegevens in
`~/.teambot` blijven staan).

Uitbrengen: zet de versie in `apps/desktop/package.json` en push de tag `v<versie>` (bijv. `v5.0.0-alpha.1`).
`.github/workflows/release.yml` bouwt dan op Windows de setup en publiceert `TeamBot-Setup-<versie>.exe` met
`SHA256SUMS.txt` als GitHub Release (prerelease zolang de versie alpha of beta bevat; nooit "latest", omdat
geïnstalleerde TeamBot 4-apps de laatste release van deze repo als update lezen). Met de hand starten op een branch
is een proefrit: de bestanden worden dan alleen een workflow-artefact.

## Nog niet gedaan

- De echte `startEngine` van apps/server bestaat nog niet (komt bij de integratie). Met de huidige `@teambot/server`
  (alleen `createApp`) meldt de schil eerlijk "exports no startEngine/start/main" en blijft in `failed`.
- `host.control`-event bestaat nog niet in het contract; tot dan leidt de schil het lampje af uit `computer_*`-calls
  (een agent die wacht tot je de muis loslaat ziet de schil pas bij de eerste call).
- Ondertekende installer, auto-update, eigen logo (nu een gegenereerd rondje), meerdere talen in de installer.
- Vensterpositie/-grootte onthouden; "pc wakker houden terwijl agents werken" (powerSaveBlocker); aanwezigheid
  (achter de pc / weg) doorgeven aan de gateway-Notifier.
- macOS/Linux: code is platformneutraal waar het kan, maar alleen Windows is gebouwd en getest; de Pause-sneltoets
  werkt alleen op Windows.
- Integratie moet in `pnpm-workspace.yaml` de build-scripts van `electron-winstaller` en `esbuild` toestaan of
  negeren (`allowBuilds`), anders eindigt `pnpm install` met `ERR_PNPM_IGNORED_BUILDS` (beide scripts zijn niet nodig;
  Electron 45 downloadt zijn binary zelf bij de eerste start).
- `extraResources` verwacht bij inpakken `apps/web/dist`, `prompts/` en `templates/`; ontbreken ze, dan slaat
  electron-builder ze over met een waarschuwing.
