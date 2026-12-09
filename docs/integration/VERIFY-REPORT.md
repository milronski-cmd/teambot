# Verify report: TeamBot 5 before it goes to users (branch v5)

An independent check of the merged v5 branch (engine, dashboard, website), done without trusting
`WIRING-REPORT.md` or `EVALS-RESULTS.md`: every number below comes from a command run for this report. What was
wrong and is now fixed has a commit; what is still not right is listed at the end, without softening.

Environment: Windows 11 Pro, Node 26.14, pnpm 12.28, headless Edge through `playwright-core`. Every engine ran on a
random free port with a fresh temp `TEAMBOT_HOME`, the loopback scripted model from the e2e tests, and every
non-loopback request refused. No paid model was called; port 4747, `%APPDATA%\TeamBot` and the TeamBot 4 checkout
were not touched.

## 1. Commands

| Command | Before the fixes | After the fixes |
|---|---|---|
| `pnpm install --frozen-lockfile` | 766 packages, exit 0 | exit 0, lockfile up to date |
| `pnpm -r typecheck` | clean | clean (19 projects) |
| `pnpm vitest run` | 143 files passed, 3 skipped; 1948 tests passed, 9 skipped | 143 files passed, 3 skipped; 1952 tests passed, 9 skipped (4 new tests) |
| `pnpm --filter @teambot/web build` | built, 1 bundler warning (see below) | built, same warning |
| `node website/build.mjs` | 20 pages + 404 | 20 pages + 404 |
| `node website/check.mjs` | 0 findings, 0 axe findings | 0 findings, 0 axe findings (22 pages, 6 widths, light and dark) |

The skipped tests are the opt-in live tests (local model, real browser). The web build warning is rolldown's
`MODULE_LEVEL_DIRECTIVE` note about `"use no memo"` in `react-compiler-runtime`; it does not affect the bundle.
`pnpm install` also lists `@tanstack/react-router` and `ai` as packages whose install scripts wait for `pnpm approve`;
nothing depends on those scripts.

## 2. The real dashboard, screen by screen

How: `node apps/server/test/e2e/serve-scripted.ts` starts the real engine (every real package, the real composition
root, the built dashboard) with a scripted loopback model that answers in Dutch, streams chat word by word, and
stands in for two of the user's own MCP tools: `gsc_query` (read-only data) and `site_publish` (publishes, needs
approval and a change proposal, as an MCP server with `requireChangeProposal` would). Then
`node apps/server/test/e2e/dashboard-tour.mjs <url>` drives the dashboard like a person and fails a step on any console
error or warning, any HTTP status of 400 or more, any failed request, a missing result, or a dead control. The final
run on a fresh engine passed every step: 17 of 17 steps ok, no blocked requests.

| Step | What was done against the real API | Result |
|---|---|---|
| Vandaag (empty and after work) | Fresh install, then again after the tasks finished: counters, waiting, results, goals | ok |
| Chat with the chief of staff | Asked a question; the answer streams word by word (checked mid-stream), then shows exactly once; "remember ..." stores a memory through the real memory tool | ok after fix 1 |
| Decision question in chat | Linkbuilding question: task, Search Console data, council with a critic, a decision approval; result card in the thread | ok after fix 2 |
| Give an assignment | Ctrl+K, "Nieuwe taak", lands on the task; the chief reads data, proposes a change (change ledger), asks to publish | ok |
| Approve in the inbox | Tool approval shows what will be published; approve; the task finishes with evidence | ok after fix 3 |
| Decisions | Decision with options, user idea, critic, evidence, certainty; Changes tab with the applied change being measured and the busy meter | ok after fix 7 |
| Runs timeline | Task list, task detail with flow, result, evidence and step log (run playback not exercised) | ok (see open issues) |
| Team / org chart | Org chart and list; "Nieuwe agent" from a description, draft, create; the agent sheet | ok after fix 5 |
| Goals | New goal with KPI, baseline and milestone; goal-check routine is created by the engine | ok |
| Memory, including undo | "Why do I know this?", edit, undo the edit from the journal (text comes back), forget (gone for good, journal scrubbed) | ok after fix 4 |
| Skills and knowledge | Skill list with stats, skill detail, knowledge tab | ok |
| Routines calendar | Week calendar from the real routines (system routines and the goal check), routine cards, new-routine dialog opened (not saved; the route sweep creates and edits routines) | ok after fix 6 |
| Computers | Empty state (no computer connected) | ok |
| Logins | New-login dialog with all kinds opened (not saved; the route sweep creates logins) | ok |
| Settings | General, Models (scripted provider shows "Werkt"), Devices with a real pairing code and QR, Channels, MCP, Security, Quality | ok |
| Dutch / English | Every screen in English; no Dutch UI label left (checked against `nl.json`, whole elements) | ok (engine-written text, see open issues) |
| Light / dark | Every screen and dialog shot in both | ok |

Screenshots: `docs/screenshots/`, 1280x800, light and dark for every screen and dialog (`NN-name-light.png`,
`NN-name-dark.png`), plus the chat while streaming and Today in English. They come from the real engine with the
scripted model, not from the demo backend.

No hard-coded demo data in real mode: the demo backend (`apps/web/src/mock`) is only bundled with `VITE_MOCK=1` (the
production bundle has none of its names or texts), and the engine's demo fakes (`apps/server/src/dev-fakes.ts`) are
only used with `--fake`.

## 3. Every route of the HTTP API

`node apps/server/test/e2e/route-sweep.ts <url> <token>` calls every route of `packages/contracts/src/api.ts` over real
HTTP with valid params and bodies, as the dashboard and as a paired phone, and checks every 2xx body against the route's
response schema.

- 92 of 92 API routes and 3 of 3 live routes called (97 calls). No 5xx, no 501, no 503, every 2xx body matches its
  schema.
- The 4xx answers are the documented ones for the case tried: `answerTask` 409 (task not waiting), `memoryUndo` of a
  forget 409 (forgetting is final), `memoryItem` of a forgotten item 404, `learningAction` 404 (no proposal),
  `loginStation` 400 (API-key login has no browser sign-in), `mcpSignIn` 400 (stdio server has no OAuth),
  `revokeSender` 404 (no such sender).
- iPhone, with a device token from `POST /devices/pair`: `GET /today`, `/approvals`, `/tasks`, `/decisions`,
  `/providers`, `POST /chat`, `POST /tasks` all 200 with matching bodies; `PUT /devices/:id/push-token` 200;
  `PUT /settings` and `POST /system/shutdown` 403 local-only; SSE `/events` with the device token in the query and as
  bearer: 200 `text/event-stream` with events; without a token 401; the station live view refuses the device (403),
  the computer live view streams MJPEG (200); after revoking the device every call is 401.

`apps/server/test/e2e/routes.test.ts` (in `pnpm vitest run`) already covers the routes with the session token; the
sweep adds the phone's view.

## 4. Things that pretended to work

Searched for TODO/FIXME, empty catches, placeholder text, demo data in real mode and contract shapes the dashboard
does not render, and compared every screen with what the engine really sends. No TODO or FIXME in `src`; the 57
empty `catch {}` blocks are cleanup and best-effort paths (closing files, optional storage), none hides a user-visible
failure. What did pretend to work is in the next section.

## 5. Bugs found and fixed

| # | What the user saw | Cause | Commit |
|---|---|---|---|
| 1 | Every streamed chat answer appeared twice until a reload | The engine streams under a per-step message id and saves the answer under another id (with `runId`); the dashboard only matched ids | `a216f71` |
| 2 | Under every finished task in the chat a raw box "taskId tsk_... outcome needs-decision" | The orchestrator sends `task-result` and `task-question` cards that `CardData` did not list; now listed (additive) and shown as outcome + link, options as quick answers | `1657842` |
| 3 | A tool approval did not say what would be done ("Chef-staf wil de tool site_publish uitvoeren ...") | The input was only in `payload.input`; the inbox and Today now show it | `7fbd79d` |
| 4 | "Vergeten" promised it could be restored; the journal offered an Undo that always failed | The engine forgets for real and refuses undo (409); the dialog now says it is final, forget entries show no undo, the demo backend behaves the same | `a2d49fe` |
| 5 | Org chart broken in the built app: nodes stacked at the left, no lines, no zoom controls, an empty strip | The React Flow stylesheet import was lost in an earlier refactor | `849d0ab` |
| 6 | "Schema 15 * * * *" for the memory routine, a dangling "·" after system routines, "gestart door jij" | No hourly case in the cron describer, no label for routines without an agent, grammar | `c39a8df` |
| 7 | A CTR baseline of 2.1% showed as "0,02" (and "0" in the chat card) | Fixed 1-2 decimals for metrics of any scale; now `fmt.metric` | `5b3a7f4` |

Fix 2 adds two card kinds to `CardData` in `packages/contracts/src/channel.ts`. It is additive (old messages still
parse) and describes what the orchestrator already sends; it is the only contract change.

Tooling for repeating all of this: `bd432ca` (scripted engine, dashboard tour, route sweep; the scripted model can
now stream word by word). Screenshots: `bf85ac2`.

## 6. Still not right

Real gaps, in order of how much a user will notice them:

1. **"Recent afgehandeld" in the inbox never shows anything.** `GET /approvals` returns only pending approvals
   (`ApprovalService.pending()`), while the inbox expects recent decided ones in the same list. Fixing it needs a
   contract addition (for example `ApprovalService.recent()` and `GET /approvals?status=decided`); not done here.
   **Fixed** (`28c59d4`, ws/fixes): `ApprovalService.decided({ since?, limit? })` and `GET /approvals?status=decided`
   (additive; plain `GET /approvals` stays pending-only); the inbox reads the five most recently decided.
2. **Engine-written text follows the agent's language, not the dashboard's.** With the dashboard in English, approval
   titles and explanations ("Besluit nodig (wijkt af van jouw idee) ...", "Onderbouwing: ..."), task titles and
   routine names ("Doelcontrole: ...") stay Dutch. The other way round, the goal-check routine card shows the agent
   prompt in English ("Review progress on goal ...") on a Dutch dashboard.
   **Fixed** (`45fbcd3`, ws/fixes): everything the engine writes for the person follows `Settings.locale`, read when
   the text is written; agent-only text keeps the agent's language; engine-given routine names are relabelled when the
   locale changes; the dashboard follows and saves Settings.locale (CONTRACT-DECISIONS section 16). Still in English
   or the agent's language: engine diagnostics (run errors, paused and stop-all messages, system warnings), the agent
   templates that become a task goal (routine run, follow-up, ladder consult), knowledge item summaries, the lock page
   before pairing (Accept-Language), and texts stored before the switch.
3. **The run step log shows raw step output** as `key: value` lines (`title: ...`, `doneWhen: ...`), and the agent
   sheet shows the model as `role:act`. Readable for a developer, not for the user.
4. **Tool approvals have a generic title**: "Chef-staf wil site_publish gebruiken" uses the tool id. The input is now
   shown below it (fix 3), but the title itself does not say what happens.
   **Fixed** (`42c32b1`, ws/fixes): the title says what the call will do ("SEO wil de titel of beschrijving van
   example.nl/kopen wijzigen", "Chef-staf wil op het web zoeken naar “…”"): the change it carries out, else the tool's
   own describer (every core tool, MCP tools from their title and server label), else its action with the main input
   fields. CLI-tool cards (Claude Code, Codex, ACP) get the same kind of title and a readable explanation instead of
   JSON, and `web-search`/`web-fetch` now count as reads, not system changes.
5. **Chat order with fast models**: the chief's "I made a task of it" reply is saved when the chat run ends, so a
   task that finishes sooner puts its result card above that reply. With real models the task is usually slower.
   **Fixed** (`5ef381e`, ws/fixes): a task created in a chat turn holds its result and question cards until that
   turn's reply is saved (at most 10 minutes), so the reply always comes first.
6. **Memory tool failures look successful in the timeline**: memory tools return `{ success: false, error }` as a
   normal result, so the run timeline marks the call ok (the model does see the error).
   **Fixed** (`722d179`, ws/fixes): an expected failure throws `ToolFailure`; the gate answers `ok: false` with the
   error and the output, so the timeline marks it failed and the model still sees the details.
7. `POST /memory/journal/batch/:id/undo` with an unknown batch answers 200 `{ undone: 0 }` instead of 404.
   **Fixed** (`f66dca3`, ws/fixes): 404 `not-found`.
8. Today's "Vraag je chief of staff" button shows a Ctrl K hint but opens the chat; Ctrl K opens the command bar.
9. The task header shows the task type as its raw id ("decision", "seo") next to Dutch badges.
10. The demo backend (`VITE_MOCK=1`, used for the website screenshots) shows chat cards the engine never sends
   (proposal, approval, goal, change cards) and a full team; a new install looks emptier than the website.

Also on ws/fixes: the device dashboard cookie `tb_device` now has `Max-Age` 30 days (`b80bb90`), so the iPhone
app's web view no longer shows the sign-in page after a restart; it stays HttpOnly, SameSite=Strict, host-bound and
GET/HEAD-only, and is checked against the live device record on every request (revoking still ends it at once). The
iPhone app's routes (`/today`, `/approvals`, `/decisions`, `/providers`) answer as before with a device token
(`df4ccbb`; only additive changes).

Not verified here: the Electron shell, the iPhone app itself (only its API), a visible browser sign-in, Telegram and
e-mail channels, real MCP servers, real model providers, the Windows service and the NSIS installer, and the CI and
release workflows (they only run on GitHub; nothing was pushed). The evals were not re-run.
