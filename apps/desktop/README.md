# @teambot/desktop — Electron-schil

Het scherm op de Engine (plan 2.1, 2.2 en 8.6). De schil start de Engine in een Electron `utilityProcess`, laadt het
dashboard dat de Engine serveert, en blijft in het systeemvak draaien als je het venster sluit: agents werken door.
Contracts v2: poort, taaknamen, omgevingsvariabelen, sessiecookie, `StartEngine` en alle routes komen uit
`@teambot/contracts` (`system.ts`, `api.ts`); er staan geen eigen kopieën of `CONTRACT-PROPOSAL`-markeringen meer in.

Wat werkt (en getest is):

- **Engine in een utilityProcess** (`src/engine-host.ts` + `src/engine/host.ts`): de host importeert
  `@teambot/server` (of `TEAMBOT_ENGINE_MODULE`) en roept alleen `startEngine` aan (contract `StartEngine`) met
  `EngineStartOptions` uit `ENV` (`home`, `port`, `resourcesDir`, `webDistDir`, plus `host`, `version`,
  `signal`, `launchedBy: "desktop"`). Het antwoord wordt gecontroleerd als `EngineStartResult`; een weigering
  (`already-running`, `port-in-use`) of een module zonder `startEngine` eindigt eerlijk in `failed`, met een
  vertaalde reden in systeemvak en venster ("poort 4848 is al in gebruik door een ander programma").
- **Afsluiten** (`supervisor.stop`): eerst `POST /api/v1/system/shutdown` (de Engine stopt in zijn eigen volgorde),
  dan `engine.stop` naar de host, die `signal` afbreekt en wacht tot `EngineHandle.stop()` klaar is (database dicht)
  en dan pas stopt; de schil wacht op het einde van het proces en doodt het pas na 8 s. Het dashboardvenster gaat
  vóór de Engine dicht (anders herverbindt het zijn eventstromen en logt het fouten), het systeemvak als laatste.
  Een Engine van de Geplande taak laat de schil met rust.
- **Supervisor** (`src/engine/supervisor.ts`): wacht op `GET /api/v1/health`, herstart met oplopende pauzes, en
  eindigt in `failed` met de echte reden in plaats van te crashen (OMB #8592). Draait er al een Engine (Geplande taak
  `ENGINE_TASK_NAME`), dan koppelt de schil daaraan. Valt de eventstroom weg, dan controleert `recheck()`: een
  externe Engine die weg is → zelf starten; een eigen Engine die drie keer niet antwoordt (vastgelopen, of elders
  afgesloten terwijl het proces bleef hangen) → proces beëindigen en de gewone herstart doet de rest.
- **Live events** (`src/engine/events.ts`): SSE (`LiveRoutes.events`) met `?types=` zodat de Engine zelf filtert,
  hervatten met `?since=`, token opnieuw ophalen na 401. De schil vraagt alleen status-, goedkeurings-,
  `host.control`- en `notification`-events; tokens (`run.text`/`run.reasoning`) komen niet binnen en worden voor de
  zekerheid ook lokaal weggegooid. Eén event boven 1 MiB wordt in zijn geheel overgeslagen (geen onbegrensde buffer).
- **Momentopname zonder terugval** (`src/status.ts`, `src/pc-control.ts`): bij (her)verbinden haalt de schil agents,
  goedkeuringen en `GET /host` op. Wat na het begin van die aanvraag via SSE binnenkwam (hogere `seq`) wint; de
  stroom levert alles wat nog nieuwer is, een verouderde momentopname nooit.
- **Systeemvak** (`src/ui/tray.ts`): kleur per toestand (zie *Kleuren* hieronder), één statusregel, menu met dashboard, *Pc-bediening stoppen*
  (alleen als een agent je pc heeft), *Alle agents stoppen*, *Agents weer laten werken* (na een stop vanuit de schil),
  Engine herstarten, starten bij aanmelden, pc wakker houden, logboekmap en afsluiten. Hertekent alleen bij zichtbare
  verandering (max. 2× per seconde), en volledig bij een taalwissel.
- **Stopsneltoets** (`src/hotkey/*`), standaard `Settings.pcAccessHotkey` (`Ctrl+Alt+Pause`): stuurt
  `POST /api/v1/host/stop` (noodstop van de pc-bediening). Lukt dat niet, dan valt hij terug op de noodrem
  (stop-all, en bij een eigen Engine die niet antwoordt: proces beëindigen); een mislukte stop eindigt nooit in
  stilte. Electrons `globalShortcut` kent de Pause-toets niet, daarom registreert een klein PowerShell-hulpje
  (`resources/win-hotkey.ps1`) de toets met `RegisterHotKey` (`VK_PAUSE` én `VK_CANCEL`). Stopt het hulpje vanzelf,
  dan registreert de schil de toets één keer stil opnieuw; gaat het binnen 5 minuten weer mis, dan krijg je een melding.
- **Noodrem en hervatten** (`src/stop-all.ts`): menu-item → `POST /api/v1/stop-all` (`StopAllResult`); antwoordt een
  eigen Engine niet binnen 4 s, dan wordt dat proces hard gestopt en **niet** herstart. *Agents weer laten werken* →
  `POST /api/v1/resume-all`; gepauzeerde taken hervat je één voor één in het dashboard.
- **Lampje "agent bedient je pc"** (`src/pc-control.ts`, `src/ui/indicator.ts`): alleen gestuurd door
  `host.control` (en `GET /host` bij verbinden). Rood "Sanne bedient je pc" bij `in-use`, oranje "Sanne neemt je pc
  over zodra je even niets doet" bij `waiting-for-idle`, met "(+1 wacht)" / "(+2 wachten)" voor de rij; een lange tekst
  loopt door op een tweede regel in plaats van weg te vallen. Geen gokken meer op
  `computer_*`-toolcalls. De balk is ondoorzichtig, kan geen focus krijgen, heeft geen JavaScript, en de Stop-knop is
  een link die de schil onderschept (→ `POST /host/stop`).
- **Aanwezigheid** (`src/presence.ts`): `POST /api/v1/presence` met `{ idleSeconds, locked, shell: "desktop" }`
  bij start van de Engine en daarna elke 30 s (de Engine eist een melding van < 90 s voordat agents muis en
  toetsenbord mogen pakken), direct bij vergrendelen/ontgrendelen en na slaapstand (`powerMonitor`). Dit is het
  vangnet: zonder draaiende schil (lampje + sneltoets) geen pc-bediening.
- **Pc wakker houden** (`src/keep-awake.ts`): `powerSaveBlocker("prevent-app-suspension")` zolang een agent werkt
  of je pc heeft, plus 60 s marge tussen taken; daarna mag de pc weer slapen. Uit te zetten in het menu.
- **Meldingen** (`src/notifications.ts`): Windows-meldingen alleen voor `needs-you` (en `important-change` met
  prioriteit high/urgent). Niet als het dashboard vooraan staat (behalve urgent), dubbele events één keer, en een golf
  wordt na 3 meldingen één samenvatting per minuut.
- **Venster** (`src/ui/window.ts`): onthoudt positie, grootte en gemaximaliseerd (`desktop.json`), maar alleen als de
  titelbalk nog op een scherm valt (losgekoppelde monitor → standaard). Taalwissel in Instellingen: systeemvak, lampje
  en de eigen pagina's van de schil (starten, fout) volgen meteen, inclusief `lang`-attribuut.
  Het venster opent in het thema van het dashboard, zodat er bij het starten geen donker of licht vlak oplicht: de
  achtergrond en de eigen pagina's van de schil gebruiken `--bg`/`--ink`/`--accent` van het dashboard.
  `Settings.theme` wordt bij elk ophalen van de instellingen in `desktop.json` bewaard (de schil kent het thema dus
  al voordat de Engine antwoordt); "system" volgt Windows (`nativeTheme`). Een wissel in Instellingen, met de
  zon/maan-knop of in Windows past achtergrond en schilpagina meteen aan.
- **Kleuren** (`src/ui/icons.ts`, `src/ui/html.ts`): het systeemvak gebruikt de lichte tokens van het dashboard
  (`apps/web/src/styles.css`): *uit* = `--field`, *wacht op jou* = `--warning`, *agent bedient je pc* = `--danger`
  (met witte stip), *fout* = `--danger-text`. **Met opzet lichter**: *klaar* en *aan het werk* houden de tint van
  `--success` en `--accent` maar zijn lichter (`#319751`, `#209993` in plaats van `#2d8949`, `#00706d`): een
  rondje van 16 px moet op de donkere én de lichte taakbalk van Windows 11 minstens 3:1 contrast halen, en het
  donkere teal van `--accent` haalt op een donkere taakbalk maar 2,75:1. De test `ui.test.ts` rekent dat na
  vanuit `styles.css`. *Fout* blijft donkerrood (2,3:1 op een donkere taakbalk) om niet op het rood van
  pc-bediening te lijken.
- **Rechten** (`src/ui/permissions.ts`): één regel voor `setPermissionRequestHandler` én
  `setPermissionCheckHandler`: alleen de origin van de Engine, alleen klembord-schrijven en volledig scherm.
- **Logboek** (`src/log.ts`): regels worden in het geheugen verzameld en elke 250 ms in één asynchrone append
  weggeschreven, met de bestandsgrootte in het geheugen (geen `stat` per stukje engine-uitvoer op de hoofdthread).
  Een vloed boven 4 MiB laat de oudste uitvoer vallen met een regel "… bytes dropped". Tokens worden gemaskeerd;
  bij afsluiten wordt alles nog weggeschreven.
- **Eén instantie**, venster sluiten = verbergen, tweede start toont het venster.
- **Starten bij aanmelden** (`src/autostart.ts`): de geïnstalleerde app zet zichzelf (verborgen, `--hidden`) bij
  aanmelden, ook als de Engine een eigen Geplande taak heeft: sneltoets, lampje en aanwezigheid zitten in de schil.
- **Installer** (`electron-builder.yml`): per gebruiker, one-click NSIS, geen admin, naast een bestaande TeamBot 4
  (eigen appId `app.teambot.v5`, map `%LOCALAPPDATA%\Programs\teambot-5`, snelkoppeling "TeamBot 5").
  `extraResources`: `apps/web/dist` → `resources/web`, `prompts/`, `templates/`, `skills/`. De Engine krijgt
  `resources/` als `TEAMBOT_RESOURCES_DIR` en `resources/web` als `TEAMBOT_WEB_DIST` (in ontwikkeling: de repo-root
  en `apps/web/dist`). `pack:dir`/`dist` bouwen eerst het dashboard en stoppen als er iets ontbreekt
  (`scripts/check-resources.ts`), in plaats van een installer zonder dashboard te maken.

Muisgehapper (OMB #7359): de schil doet geen werk per token, schrijft logboeken gebundeld, werkt het systeemvak hooguit
2× per seconde bij, en gebruikt geen transparante vensters of taakbalk-voortgang. Het dashboard zelf (apps/web) moet
streamende tekst ook gebundeld tekenen.

## Starten

```
pnpm --filter @teambot/desktop start            # Electron op de .ts-bronnen
pnpm --filter @teambot/desktop smoke            # echte Electron + nep-Engine: lampje, Stop → host/stop, aanwezigheid, afsluiten
TEAMBOT_SMOKE_KEYS=1 pnpm --filter @teambot/desktop smoke   # ook een echte Ctrl+Alt+Pause (synthetisch) sturen
pnpm --filter @teambot/desktop pack:dir         # dashboard bouwen + controle + bundel (esbuild) + electron-builder --dir
pnpm --filter @teambot/desktop dist             # idem + NSIS-setup: apps/desktop/release/TeamBot-Setup-<versie>.exe
```

Omgevingsvariabelen: de contract-`ENV` (`TEAMBOT_HOME`, `TEAMBOT_PORT` standaard `DEFAULT_ENGINE_PORT` = 4848,
`TEAMBOT_RESOURCES_DIR`, `TEAMBOT_WEB_DIST`), en alleen voor de schil `TEAMBOT_ENGINE_MODULE`,
`TEAMBOT_ENGINE_TASK` (standaard `ENGINE_TASK_NAME`) en `TEAMBOT_DESKTOP_AUTOSTART=0` (aanmeld-item niet aanraken).

(Het script heet `pack:dir` omdat `pnpm pack` de ingebouwde tarball-opdracht van pnpm is.)

Waarom een bundel bij inpakken: Node stript geen types in bestanden onder `node_modules`, en daar staan de
workspace-pakketten in `app.asar`. `scripts/bundle.ts` maakt daarom `dist/main.mjs`, `dist/engine-host.mjs` en
`dist/server.mjs`; in ontwikkeling draait alles direct op de `.ts`-bestanden. Voor de Engine-bundel
(`src/packaging.ts`):

- `scripts/engine-entry.ts` geeft de platformpakketten statisch mee aan `startEngineWith` (de dynamische
  `loadPackageFactories` zoekt `.ts`-bestanden die in de bundel niet bestaan).
- `import.meta.url`/`dirname`/`filename` in `apps/server` en `packages/*` wijzen in de bundel naar de plek van het
  bronbestand onder `resources/` (`relocateImportMeta`); een ander gebruik van `import.meta` laat de build falen.
- Wat die pakketten naast hun bron lezen (i18n-JSON, `packages/mcp/bin`, …) komt op dezelfde paden in `resources/`.
- Wat niet te bundelen is (`ENGINE_EXTERNALS`: `playwright-core`, `sqlite-vec` met `vec0.dll`,
  `@huggingface/transformers` met `onnxruntime-node`) gaat met zijn hele afhankelijkheidsboom naar
  `resources/node_modules`, in de structuur die Node's opzoekregels verwachten (een tweede versie genest onder wie
  hem nodig heeft); het staging-script controleert dat elke `require` iets vindt. Het zijn N-API-modules of laadbare
  extensies: geen rebuild voor Electron nodig. `onnxruntime-web` (al in de node-build van transformers ingebakken)
  en de binaries voor andere platforms gaan niet mee. `sharp` gaat ook niet mee (`ENGINE_STUBS`): transformers.js laadt
  het alleen voor afbeeldingen, TeamBot geeft lokale modellen alleen tekst, en sharp's kant-en-klare libvips (20 MB)
  bevat LGPL-3.0-bibliotheken waarvan het npm-pakket de licentieteksten en bronnen niet meelevert. Een stub van een
  paar regels neemt zijn plaats in; wie hem aanroept krijgt een duidelijke fout.
- electron-builder laat een map `node_modules` bovenaan een `from` stilletjes vallen; daarom staat
  `dist/engine/node_modules` apart in `extraResources`.
- **Licenties** (`src/licenses.ts`): de bundelstap schrijft `dist/licenses/THIRD_PARTY_LICENSES.txt` (in de app
  `resources/licenses/THIRD_PARTY_LICENSES.txt`) met elk npm-pakket waarvan de app code meedraagt: de drie bundels
  (uit de esbuild-metafile, alleen invoer met bytes in de uitvoer), `resources/node_modules` en het dashboard
  (`apps/web/dist/bundled-packages.json`, geschreven door een Vite-plugin; daarom eerst het dashboard bouwen). Per
  pakket: naam, versie, de licentie waaronder we het gebruiken, repository, auteur en de volledige LICENSE-, NOTICE-
  en third-party-notice-bestanden; ontbreekt een bestand, dan volgt de standaardtekst (MIT, Apache-2.0) één keer
  achteraan. Ook de `THIRD_PARTY_NOTICES.md` van elk eigen pakket (overgenomen code) staat erin. Toegestaan:
  `0BSD`, `Apache-2.0`, `BlueOak-1.0.0`, `BSD-2-Clause`, `BSD-3-Clause`, `CC-BY-4.0`, `CC0-1.0`, `ISC`, `MIT`, `MIT-0`, `MPL-2.0`
  (bestandsniveau, ongewijzigd, bron via de repository), `Python-2.0`, `Unlicense`, `Zlib`; bij "A OR B" telt de eerste
  toegestane. GPL, LGPL, AGPL, EUPL, SSPL, niet-commercieel en source-available, "SEE LICENSE IN", een onbekende of
  ontbrekende licentie, of een pakket zonder licentiebestand waarvoor we geen standaardtekst hebben: de pack stopt en
  noemt elk pakket. Electron en Chromium leveren `LICENSE.electron.txt` en `LICENSES.chromium.html` naast
  `TeamBot.exe`. Het dashboard toont alles onder Instellingen › Algemeen › Licenties (`GET /api/v1/licenses`).

## Factories en deps (`src/index.ts`)

Elke factory krijgt één deps-object. De schil praat met de Engine alleen over HTTP/SSE (de contract-API).

| Factory | Deps (verplicht · optioneel) |
|---|---|
| `createDesktopApp` | `config, t, log, client, supervisor, prefs, autostart, notify, createTray, createWindow, createIndicator, createHotkey, openLogs, exit, presence, powerSave` · `setLocale, createEventStream, pcTracker, statusModel, serviceWaitMs, presenceIntervalMs, keepAwakeGraceMs` |
| `createEngineSupervisor` | `client` (health), `fork` · `requestShutdown, log, attachExisting, externalWaitMs, bootTimeoutMs, healthPollMs, retryDelaysMs, stableUptimeMs, stopTimeoutMs, probeCount, probeGapMs, now, sleep` |
| `createEngineClient` | `baseUrl` · `home` (terugval `<home>/SESSION_TOKEN_FILE`), `fetch, timeoutMs, readTokenFile` |
| `createEventStream` | `baseUrl, token, invalidateToken, onEvent` · `onConnected, onDisconnected, types, maxEventChars, fetch, log, backoffMs, sleep` |
| `runEngineHost` | `port` (parentPort), `env, importModule, exit` · `stopTimeoutMs` |
| `createStatusModel` | `t` · `debounceMs, setTimer, clearTimer` |
| `createPcControlTracker` | — |
| `createPresenceReporter` | `idleSeconds, isLocked, report` · `intervalMs, log, setTimer, clearTimer` |
| `createKeepAwake` | `blocker, enabled` · `graceMs, setTimer, clearTimer` |
| `createNeedsYouNotifier` | `show, t` · `isDashboardFocused, maxPerWindow, windowMs, now, setTimer` |
| `createStopAll` / `createResumeAll` / `createHostStop` | `client, notify, t` (+ `supervisor` resp. `escalate`) · `onStopped`/`onResumed, log, timeoutMs, formatTime` |
| `createStopHotkey` | `globalShortcut, onPress` · `win32, onChange, log, debounceMs, now` |
| `createWin32HotkeyHelper` | `spawn, scriptPath, parentPid, bindings, onHotkey` · `onExit, log, readyTimeoutMs, powershell` |
| `createTrayController` | `createTray, buildMenu, imageFromPng, t, actions, extras` · `addRepresentation` |
| `createPcControlIndicator` | `createWindow, workArea, t, lang, onStop, hotkeyLabel, agentName` |
| `createMainWindowController` | `createWindow, openExternal, baseUrl, t, lang, isQuitting, onRetry` · `bounds, prepareSession, onHiddenToTray, onHide, icon` |
| `createPermissionPolicy` | `baseUrl` · `allowed` |
| `createFileLog` | `file` · `maxBytes, now, echo, flushMs, maxPendingBytes, setTimer` |
| `createAutostart` | `app, prefs, platform, taskInstalled` · `manage` |
| `claimSingleInstance` | `app, onSecondInstance` |

`src/main.ts` is de enige plek die `electron` echt importeert (`powerMonitor`, `powerSaveBlocker`, `screen`,
`session`, `utilityProcess`, …) en alles aan elkaar knoopt.

## Wat de andere kant moet doen (andere pakketten)

De schil volgt het contract; deze punten liggen buiten dit pakket:

- **apps/server**: `startEngine` volgens `StartEngine` exporteren (anders blijft de schil eerlijk in `failed`:
  "exports no startEngine"). `EngineHandle.stop()` moet aansluiten op een afsluiting die `POST /system/shutdown` al
  begon (zelfde belofte, niet twee keer stoppen): de schil stuurt direct na die POST `engine.stop` naar de host, die
  `stop()` aanroept en pas daarna het proces beëindigt. Verder: `?types=` op `/events`, `/presence`, `/host`,
  `/host/stop`, `/resume-all`, en prompts/templates/skills uit `resourcesDir` en het dashboard uit `webDistDir`.
- **packages/computer**: `host.control` publiceren bij elke wijziging (ook `waiting-for-idle`, `queue`,
  `stoppedUntil`) en host-invoertools weigeren zonder aanwezigheid van < 90 s. Zonder dat event toont het lampje niets.

## Hergebruikt

Uit OpenMausBot (Apache-2.0, zie `THIRD_PARTY_NOTICES.md`): supervisor-logica, aanmeld-item met verborgen-start-
argument, single-instance, opzet van `electron-builder.yml`. Niet overgenomen: hun auto-updater (OMB #4353/#6532),
de GUID-identiteit van het tray-icoon, cloud/Composio/telemetrie. Geen code uit Bloks of OpenBot. De schil heeft geen
prompts (geen modelaanroepen), dus geen `prompts/desktop/`.

## Tests

`pnpm vitest run apps/desktop`: 135 tests, zonder netwerk (alleen loopback naar een nep-Engine in de test), met een
tijdelijke `TEAMBOT_HOME`. Op Windows registreert één test echt een obscure sneltoets (Ctrl+Alt+Shift+F23) via
`RegisterHotKey` en geeft hem meteen weer vrij. "Niets doen is goed"-gevallen: zonder `host.control` geen lampje (ook
niet bij `computer_*`-calls); samenvattingen, info en gewone wijzigingen geven geen melding; een stilstaande TeamBot
houdt de pc nooit wakker. `pnpm --filter @teambot/desktop smoke` (echte Electron, nep-Engine via `startEngine`) gaf
na deze wijzigingen SMOKE OK, inclusief afsluiten via `/system/shutdown` zonder kill.

Echte test van de ingepakte app (9 dec 2026, `pack:dir`, playwright-core `_electron` op `release/win-unpacked`,
tijdelijke `TEAMBOT_HOME`, willekeurige poort, `TEAMBOT_DESKTOP_AUTOSTART=0`): Engine gezond in de utilityProcess
"TeamBot Engine" (~1,4 s), sqlite-vec geladen uit `resources/node_modules`, Vandaag zonder consolefouten in licht en
donker, systeemvak (kleur, regel, menu, noodrem en hervatten), lampje (rood/oranje, Stop-knop, synthetische
Ctrl+Alt+Pause, menu-item), venster sluiten = systeemvak, tweede start toont het eerste venster, foutpagina bij
bezette poort met werkende Opnieuw-knop, afsluiten in < 0,1 s zonder achtergebleven processen. Schermafbeeldingen in
`docs/screenshots/desktop/`. `dist` gaf `TeamBot-Setup-5.0.0-alpha.0.exe` van 151 MB (2479 bestanden, 509 MB
uitgepakt); de installer zelf is niet uitgevoerd.

## Ondertekenen en updates

De setup is **niet ondertekend**: SmartScreen toont "onbekende uitgever". Volgende stap: een code-signing-certificaat
(bij voorkeur Azure Trusted Signing) in `win.azureSignOptions`; dat vraagt een certificaat van de eigenaar en kan
niet vanuit dit pakket. Zet nooit `publisherName` zonder echte ondertekening. Er is bewust **geen auto-updater**: een
nieuwe versie is een nieuwe setup (de per-gebruiker-NSIS sluit de draaiende app en vervangt hem; gegevens in
`~/.teambot` blijven staan).

Uitbrengen: zet de versie in `apps/desktop/package.json` en push de tag `v<versie>` (bijv. `v5.0.0-alpha.1`).
`.github/workflows/release.yml` bouwt dan op Windows de setup en publiceert `TeamBot-Setup-<versie>.exe` met
`SHA256SUMS.txt` als GitHub Release (prerelease zolang de versie alpha of beta bevat; nooit "latest", omdat
geïnstalleerde TeamBot 4-apps de laatste release van deze repo als update lezen). Met de hand starten op een branch
is een proefrit: de bestanden worden dan alleen een workflow-artefact.

## Nog niet gedaan

- Ondertekende installer (certificaat nodig, zie hierboven), eigen logo (nu een gegenereerd rondje), meerdere talen
  in de installer.
- macOS/Linux: de code is platformneutraal waar het kan, maar alleen Windows is gebouwd en getest; de Pause-sneltoets
  werkt alleen op Windows (andere toetsen via `globalShortcut` overal).
- TeamBot 4 vervangen (zelfde appId/map) is een beslissing voor fase 3; tot dan installeert v5 ernaast.
- De gebundelde Engine-code (`dist/server.mjs`) heeft nog geen volledige licentielijst: esbuild schrijft alleen
  `/*!`- en `@license`-commentaren naar `server.mjs.LEGAL.txt`. De pakketten in `resources/node_modules` hebben hun
  eigen `LICENSE`.
- `engine.log` toont bij elke start de Node-waarschuwing `DEP0040` (`punycode`) uit een afhankelijkheid.
