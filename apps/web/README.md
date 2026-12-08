# @teambot/web

The TeamBot dashboard: "mission control" for your agent team. Less text, more overview. React 19, Vite 8,
TanStack Router + Query, Tailwind 4, shadcn/ui components (copied in), lucide icons, React Flow for the org chart.
Dutch by default, English available; light and dark; keyboard first (Ctrl+K everywhere).

## Screens

| Route | Screen | What you see |
| --- | --- | --- |
| `/` | Vandaag | What waits for you (approve inline), who works now, cost today, goal progress, results ("Niets nodig" is a result), quiet routines. |
| `/chat` | Chat | Chief of staff (or any agent), streamed replies, answers as cards (tables, approvals, proposals, goals), stop button. |
| `/inbox` | Inbox | Approvals (once / this task / always for this agent), agent questions with inline answer, learning proposals. |
| `/team` | Team | Org chart (React Flow, keyboard-reachable nodes) or list; live status; profile, skills, memory, routines, results; edit autonomy/budget; create an agent from a description. |
| `/goals` | Doelen | KPI cards with progress, trend sparkline from readings, baseline delta, source; milestones. |
| `/runs` | Runs | Tasks with filters, step tracker (understand → report), done-when + evidence, step-by-step playback of a run with the skills from the trace. |
| `/decisions` | Beslissingen | Proposal + critic + data, "Spreekt je tegen" badge, do-nothing option, approve inline; change ledger with measured effect. |
| `/skills` | Skills & kennis | Skills with success rate and problem reports, pin/disable/promote, install with safety scan; knowledge search and watchers; learned this week. |
| `/memory` | Geheugen | Search, kind filters, source on every fact, edit, forget (with confirmation) and undo via the journal. |
| `/routines` | Routines | Week calendar from the schedule, plain-language triggers, on/off, quiet-when-nothing, wake PC, catch-up. |
| `/logins` | Logins | Status per login, which agents may use it, open the login station to log in yourself. |
| `/settings` | Instellingen | Language, theme, notifications; model providers (usage windows, write-only API keys, routing); devices with pairing QR; security log with hash-chain check. |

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
}
// Dashboard: { App, router, queryClient, replies, mount(el): () => void }

createApiClient(deps: { transport: Transport; validateResponses?: boolean /* default true */ }): ApiClient
httpTransport(deps?: { baseUrl?: string; token?: string | (() => string | undefined); fetch?: typeof fetch }): Transport
createSseEvents(deps?: {
  baseUrl?: string; token?: string | (() => string | undefined); fetch?: typeof fetch;
  since?: number; minRetryMs?: number /* 1000 */; maxRetryMs?: number /* 15000 */;
  validate?: boolean /* true */; sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}): LiveEvents
createMockBackend(deps?: { now?: () => Date; latencyMs?: number; streamDelayMs?: number; ambient?: boolean }): MockBackend
// MockBackend: { api, events, bus: MemoryBus, transport, idle() }
```

- `createApiClient` validates request bodies (applying contract defaults) before sending and parses every response with
  the route's response schema, so drift between server and contract fails loudly (`ApiError` kind `contract`).
- `createSseEvents` reads `GET /api/v1/events?since=<seq>` over `fetch` (so it can send `Authorization: Bearer`), parses
  `text/event-stream`, validates each `data:` line as a `TeamBotEvent`, drops duplicates by `seq`, reconnects with
  exponential backoff and resumes from the last seq. The first connection is live-only (no `?since=`, unless `since` is
  given), because the server replays its whole log for `?since=0`. After a reconnect it fires `onResync`: the dashboard then marks
  open streamed replies as incomplete (`run.text` is not persisted) and refetches everything.
- `createMockBackend` implements the whole `Api` table in memory on the same contract types and event semantics, with
  fictional Dutch demo data (`src/mock/seed.ts`). It never touches the network or real user data.

## Running

```sh
pnpm --filter @teambot/web dev:mock   # demo data, no server needed (VITE_MOCK=1)
pnpm --filter @teambot/web dev        # proxies /api to TEAMBOT_API (default http://127.0.0.1:8790)
pnpm --filter @teambot/web build      # static files in apps/web/dist
pnpm --filter @teambot/web typecheck
pnpm vitest run apps/web
```

How `apps/server` serves it: serve `apps/web/dist` as static files with an SPA fallback to `index.html`, on the same
origin as `/api/v1`. The token is read from `<meta name="teambot-token" content="…">` (inject it when serving to the
local desktop shell) or from `localStorage["teambot.token"]` (saved after pairing). `VITE_API_BASE` sets another
origin at build time. Under `file://` the router switches to hash history.

## Reuse

- OpenMausBot (Apache-2.0): Markdown block splitting for streaming replies, and the streamed-reply store design
  (both adapt T3 Code, MIT). See `THIRD_PARTY_NOTICES.md`.
- shadcn/ui (MIT): button, badge, card, input, dialog, tabs, switch, progress, skeleton, restyled.
- Design ideas only (no code) from Bloks: cost per agent, answers as cards.

## Contract proposals (local types marked `// CONTRACT-PROPOSAL:`)

- `Message.cards` is `{ type: string; data: Record<string, unknown> }`; the dashboard defines typed cards
  (`table`, `approval`, `proposal`, `goal`) in `src/components/message-cards.tsx`. Proposal: a discriminated union in contracts.
- `getRun` returns `events: unknown[]`; proposal: `TeamBotEvent[]` (the dashboard parses them itself for now).
- No `listRuns` endpoint: runs are reached through tasks (`getTask`).
- Decisions have no approve/reject endpoint; the dashboard relies on an `Approval` with `payload.decisionId`.
- Action names for `/tasks/:id/:action`, `/skills/:id/:action`, `/learning/:id/:action` are free strings; proposal: enums
  (`pause|resume|cancel`, `pin|unpin|enable|disable|promote|archive`, `accept|reject|rollback`).
- No API for chat channels (Telegram/WhatsApp/e-mail) and no audit verify endpoint.
- `memorySearch` with an empty query: the dashboard expects "most recent first".
- SSE: document `?since=` as the resume mechanism and `Authorization: Bearer` on `/events` (EventSource cannot send it).

## Nog niet gedaan

- Chatkanalen koppelen (Telegram, WhatsApp, e-mail): er is nog geen API; Instellingen toont een notitie.
- Bijsturen van een lopend antwoord (`steer`) heeft nog geen UI; alleen stoppen.
- Doelen, KPI's en routines aanmaken of bewerken (alleen aan/uit, stil-als-niets, pc wekken, inhalen); watchers
  bewerken; logins bewerken (welke agents) en teams beheren; agent verwijderen.
- Organogram: rapportagelijnen verslepen om `reportsTo` te wijzigen.
- Geheugen: nieuw feit toevoegen en de scope wijzigen.
- Kaarten voor MCP Apps; onbekende kaarttypes tonen een eenvoudige sleutel/waarde-weergave.
- Beveiligingslog: alleen de koppeling van de geladen regels wordt gecontroleerd; de hashes zelf herberekent de server.
- Computers-scherm (API geeft `unknown[]`).
- Geen end-to-end test in een echte browser en geen automatische axe/contrastcontrole; toegankelijkheid is met
  semantische HTML, labels, focusringen en toetsenbord opgezet en met Testing Library-rollen getest.
- `pnpm add` zette `minimumReleaseAgeExclude`-regels in `pnpm-workspace.yaml` voor vier recente pakketversies.
