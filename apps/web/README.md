# @teambot/web

The TeamBot dashboard: "mission control" for your agent team. Less text, more overview. React 19, Vite 8,
TanStack Router + Query, Tailwind 4, shadcn/ui components (copied in), lucide icons, React Flow for the org chart.
Dutch by default, English available; light and dark; keyboard first (Ctrl+K everywhere).

## Screens

| Route | Screen | What you see |
| --- | --- | --- |
| `/` | Vandaag | What waits for you (approve inline), who works now, cost today, goal progress, results ("Niets nodig" is a result), quiet routines. |
| `/chat` | Chat | Chief of staff (or any agent), streamed replies, answers as cards (table, approval, proposal, goal, change), steer a running reply (type while it streams), stop button. |
| `/inbox` | Inbox | Approvals (once / this task / always for this agent), agent questions with inline answer, learning proposals (approve, reject, roll back). |
| `/team` | Team | Org chart (drag a card by its grip onto its new manager), list, or teams (lead, budget, members, move agents). Profile with reports-to (loops refused), logins the agent may use, delete. Create from a description or install a template. |
| `/goals` | Doelen | KPI cards (progress also for "down" KPIs without baseline), trend from readings, milestones; create, edit and delete goals with KPIs, milestones and a review schedule. |
| `/runs` | Runs | Tasks or all runs (also chat turns) with filters; step tracker, step log, done-when + evidence, run report; answer the question of a waiting task; steer a running run; step-by-step playback with the skills from the trace. |
| `/decisions` | Beslissingen | Proposal + critic + data, "Spreekt je tegen", recommended option and "your idea" badges, warnings, needs-data; change ledger with rejection reason, necessity and measured effect; anti-busy statistics (30/90 days/all). |
| `/skills` | Skills & kennis | Skills with success rate, pin/disable/promote/roll back/archive, install with safety scan; knowledge search (debounced), forward a link, watchers (create, edit, delete); learned this week. |
| `/memory` | Geheugen | Search, kind filters, source on every fact, "why do I know this" (history), add a fact, edit content and scope, pin, forget (with confirmation), undo one change or a whole night of consolidation. |
| `/routines` | Routines | Week calendar, plain-language triggers; create, edit and delete routines (cron, interval, once, webhook with optional token, feed, page change, goal check); recent jobs with their results. |
| `/logins` | Logins | Status per login, add/edit with which agents may use it, write-only secrets per kind (bot token, API key, username/password/TOTP), login station with live view. |
| `/computers` | Computers | Who controls your own PC (free / in use / waiting until you are away), "go ahead for 10 min", stop; agent computers with live view. |
| `/settings` | Instellingen | General (language, theme, notifications, never-allowed tools), model providers (state, usage windows, write-only keys, custom OpenAI-compatible endpoints, routing), devices (pairing QR, push), chat channels (Telegram, e-mail, approved senders), MCP servers (add, edit, sign in), security (resume after the kill switch, server-side audit check, audit log), quality (latest eval report). |

A kill switch ("Alles stoppen") sits in the sidebar footer: it calls `POST /stop-all`, shows what stopped and keeps a
banner with "Hervatten" until `POST /resume-all`.

## Factories (`src/index.ts`)

Every factory takes one deps object. Optional deps are optional.

```ts
createDashboard(deps: DashboardDeps): Dashboard
interface DashboardDeps {
  api: ApiClient;              // typed client over the contracts Api table
  events: LiveEvents;          // subscribe side of the EventBus contract + connection state
  history?: "browser" | "hash" | "memory" | RouterHistory; // default "browser"; "hash" for file:// (Electron)
  initialPath?: string;        // start path for memory history (tests)
  locale?: Locale;             // force the UI language; default: stored choice, then "nl"
  demo?: boolean;              // shows the "Demo" badge
  queryClient?: QueryClient;   // bring your own TanStack QueryClient
  liveUrl?: (path: string) => string | undefined; // URL for an MJPEG live route (<img src>); omit without a server
}
// Dashboard: { App, router, queryClient, replies, mount(el): () => void }

createApiClient(deps: { transport: Transport; validateResponses?: boolean /* default true */ }): ApiClient
httpTransport(deps?: { baseUrl?: string; token?: string | (() => string | undefined); fetch?: typeof fetch }): Transport
createSseEvents(deps?: {
  baseUrl?: string; token?: string | (() => string | undefined); fetch?: typeof fetch;
  since?: number; types?: TeamBotEventType[]; minRetryMs?: number /* 1000 */; maxRetryMs?: number /* 15000 */;
  validate?: boolean /* true */; sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): LiveEvents
createMockBackend(deps?: { now?: () => Date; latencyMs?: number; streamDelayMs?: number; ambient?: boolean }): MockBackend
// MockBackend: { api, events, bus: MemoryBus, transport, idle() }

resolveCredential(deps?: { baseUrl?; fetch?; storage? }): Promise<{ token; kind: "session" | "device" } | undefined>
pairBrowser(deps: { code; name; baseUrl?; fetch?; storage? }): Promise<{ device; token }>
streamUrl(baseUrl, path, token?, query?): string   // /api/v1 + path + ?access_token= for <img> and other header-less places
```

- `createApiClient` validates request bodies (applying contract defaults) before sending and parses every response with
  the route's response schema, so drift between server and contract fails loudly (`ApiError` kind `contract`). Error
  bodies `{ error: code, message }` become `ApiError` with `code` and `message`.
- `createSseEvents` reads `GET /api/v1/events?since=<seq>` over `fetch` (so it can send `Authorization: Bearer`), parses
  `text/event-stream`, validates each `data:` line as a `TeamBotEvent`, drops duplicates by `seq`, reconnects with
  exponential backoff and resumes from the last seq. `types` adds `?types=` for views that need only a few types
  (filtered events still move the resume point). The first connection is live-only (resync `"connected"`); a reconnect
  resumes (resync `"reconnected"`): the dashboard then marks open streamed replies as incomplete (`run.text` is not
  persisted) and refetches everything.
- `createMockBackend` implements every route of the `Api` table in memory on the same contract types and event
  semantics (kill switch, steering, task questions, memory batches, a real SHA-256 audit chain, pairing, channels,
  MCP sign-in, login station), with fictional Dutch demo data (`src/mock/seed.ts`). It never touches the network or
  real user data. `test/mock-routes.test.ts` checks that it answers every route with a contract-valid response.

## Auth

`src/main.tsx` asks `GET /api/v1/session` first. On the PC itself (loopback) the server answers with the local session
token and sets the session cookie; requests also send cookies (`credentials: "same-origin"`). Anywhere else the
server refuses, and the device token saved after pairing (`localStorage["teambot.token"]`) is used. Without either,
the pair screen asks for a code from Settings > Devices on the PC (`POST /devices/pair`, platform `web`). A 401 with
a device token means the device was revoked: the token is forgotten and the pair screen returns. No token is injected
into the HTML.

## Running

```sh
pnpm --filter @teambot/web dev:mock   # demo data, no server needed (VITE_MOCK=1)
pnpm --filter @teambot/web dev        # proxies /api to TEAMBOT_API (default http://127.0.0.1:<DEFAULT_ENGINE_PORT>)
pnpm --filter @teambot/web build      # static files in apps/web/dist
pnpm --filter @teambot/web typecheck
pnpm vitest run apps/web
```

The dev proxy uses `DEFAULT_ENGINE_PORT` from `@teambot/contracts` (8790), never 4747 (TeamBot 4). The workflow notes
mention 4848 as the TeamBot 5 port; the contract constant wins here, so change it in contracts if 4848 is meant.

How `apps/server` serves it: serve `apps/web/dist` as static files with an SPA fallback to `index.html`, on the same
origin as `/api/v1`. `VITE_API_BASE` sets another origin at build time. Under `file://` the router switches to hash
history.

Bundle: the Today screen and the shell load first; every other screen, the Markdown renderer (react-markdown + GFM)
and the command bar are lazy chunks; React, TanStack and zod/contracts are vendor chunks. Every chunk stays under
Vite's default 500 kB warning (the largest is the team screen with React Flow, ~280 kB).

## Reuse

- OpenMausBot (Apache-2.0): Markdown block splitting for streaming replies, and the streamed-reply store design
  (both adapt T3 Code, MIT). See `THIRD_PARTY_NOTICES.md`.
- shadcn/ui (MIT): button, badge, card, input, dialog, tabs, switch, progress, skeleton, restyled.
- Design ideas only (no code) from Bloks: cost per agent, answers as cards.

## Nog niet gedaan (needs another package or external setup)

- **Noodstop-status lezen**: de API zegt niet of de noodstop actief is (alleen `StopAllResult.gateHalted` direct na
  `POST /stop-all`). De banner onthoudt het daarom alleen in deze browser; Hervatten staat altijd in Instellingen >
  Beveiliging. Voorstel (contracts/server): `halted?: { since }` in `TodaySummary` of een `system.halted`-event.
- **OAuth-inloggen voor logins**: er is geen route om een OAuth-login (Google Search Console e.d.) te starten; alleen
  MCP-servers hebben `POST /mcp/servers/:id/auth`. Logins met kind `oauth` tonen hun status en kunnen alleen via de
  login station of een geheim worden ingesteld. Voorstel: `POST /logins/:id/sign-in` met `authorizationUrl`.
- **Beveiligingslog bladeren**: `GET /audit` kent alleen `from`; de dashboard haalt het hele log op en toont het per
  100 regels. Voor echte paginering is een `limit` (en "ouder dan") nodig in contracts/server.
- **Kaarten voor MCP Apps** (`ui://`-resources): daar is nog geen API voor; onbekende kaarttypes tonen een eenvoudige
  sleutel/waarde-weergave.
- **Web Push in de browser**: `GET /devices/push-key` en `PUT /devices/:id/push-token` bestaan, maar een
  browser-abonnement vraagt een service worker die de server naast `index.html` moet serveren, en HTTPS (of
  localhost). De dashboard toont per apparaat alleen of push aan staat.
- **Poort**: zie Running (8790 uit contracts tegen 4848 in de opdracht).
- **End-to-end en axe**: geen test in een echte browser en geen automatische axe/contrastcontrole (vraagt nieuwe
  dependencies en een browser). Toegankelijkheid is met semantische HTML, labels, focusringen en toetsenbord opgezet
  en met Testing Library-rollen getest.
- `pnpm add` zette eerder `minimumReleaseAgeExclude`-regels in de root `pnpm-workspace.yaml`; dat bestand is niet van
  dit pakket.
