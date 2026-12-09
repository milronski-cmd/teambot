# @teambot/knowledge

Knowledge from outside and learning after tasks (plan §3.5, §1.1 "kennis van buiten"). Implements
`KnowledgeService` from `packages/contracts/src/services.ts` (contracts v2) and the platform tool `knowledge_search`.

```ts
import { createKnowledgeService, createKnowledgeTools } from "@teambot/knowledge";

const knowledge = createKnowledgeService({ db, models, events, scheduler, vault, agents, memory, skills, promptsDir });
for (const t of createKnowledgeTools(knowledge)) gate.register(t.descriptor, t.handler, t);
knowledge.upsertWatcher({ id: "w_seo_reddit", kind: "reddit", target: "r/SEO", agentIds: ["agt_seo"], cron: "0 */6 * * *", enabled: true });
await knowledge.search("spam update", "agt_seo");
await knowledge.reflect(run, transcript);            // [] is a normal answer
await knowledge.evaluateForwarded(url, "agt_seo");   // honest verdict; proposals only when useful
await knowledge.act(proposalId, "approve");          // approve | reject | rollback
knowledge.close();                                   // on shutdown: stops mirroring skill.version events
```

## Deps (one object)
| Dep | Required | Used for |
|---|---|---|
| `db: Db` | yes | Own tables, migration namespace `knowledge` (`knowledge_watchers`, `knowledge_items` + FTS5 `knowledge_fts`, `knowledge_seen`, `knowledge_snapshots`, `knowledge_proposals`, `knowledge_reflections`). Migration 2 upgrades a v1 database in place. |
| `models: ModelGateway` | yes | Role `cheap` for relevance, summaries, confirmation/contradiction checks, reflection and link evaluation (override per step with `roles`). `embed(texts, { kind })` for matching and search; the returned `model` is stored with every vector. When `embed` throws, lexical matching and full-text search are used. |
| `events?: EventBus` | no | Publishes `knowledge.added { itemId, watcherId?, agentIds }` per stored item and `system` warn events (failing watcher, failing feed of several, Reddit sign-in refused, activation postponed). Subscribes to `skill.version` to follow proposals handed to the skills service. |
| `scheduler?: Scheduler` | no | Registers the handler for `JOB_KIND.knowledgeWatch` and keeps one system routine per watcher (see below). |
| `vault?: Vault` | no | GitHub token (login `service: "github"`, secret `token`/`apiKey`/`access_token`, sent only to api.github.com) and Reddit app credentials (login `service: "reddit"`, secret `clientId` + `clientSecret`). |
| `agents?: AgentRegistry` | no | Role/description/language for relevance, summary language and link evaluation; `access.policy.internal` decides auto-activation of learning. Without a registry, relevance is skipped and every new entry is kept. With a registry but no enabled agent, a run makes no model call and stores nothing. |
| `memory?: MemoryService` | no | Activates `lesson` and `memory` proposals. Without it they stay `proposed` (approve answers 409 `not-wired`). |
| `skills?: SkillService` | no | Activates `skill-patch` (shadow version) and `new-skill` proposals; gives reflection the current text of the skills a run loaded. |
| `fetch?`, `lookup?` | no | Transport and DNS lookup; injected in tests. Default: node:http(s) with the address check at connect time. |
| `allowPrivateHosts?` | no | Intranet hosts (and their subdomains) that may resolve to private addresses. Default none. |
| `now?: Clock` | no | Clock for every timestamp, TTL and cache. |
| `promptsDir?` | no | Default `<repo>/prompts/knowledge`. |
| `officialHosts?` | no | Hosts whose RSS/page content counts as official, e.g. `["developers.google.com"]`. |
| `language?: Locale` | no | Language of item summaries (for the agents) when no agent language is known (default `en`). |
| `locale?: () => Locale` | no | Settings.locale, read when written: watcher routine names, routine results and the verdict on a forwarded link, which the person reads. Without it `language`. |
| `timeZone?` | no | Cron time zone for watcher routines (default the PC's). |
| `limits?` | no | `DEFAULT_LIMITS` in `src/types.ts`: 30 entries per run, relevance threshold 0.6, 3 proposals per run, 25 open proposals per agent, 30-day proposal TTL, 180-day history, 2000 vector candidates per search, 50 re-embeds per run, 15 s fetch timeout. |

Expected failures throw `ServiceError` from contracts: 400 `invalid-watcher`, 404 `not-found`, 409 for an action that
does not fit the proposal's state (`invalid-state`, `invalid`, `in-shadow`, `skill-changed`, `superseded`, `not-wired`).
Remote HTTP errors are `HttpError` without a `code`, so a feed's 404 never becomes an API 404.

## Watchers and the scheduler
Each watcher is a system routine: `job: { kind: "knowledge.watch", payload: { watcherId } }`, no `agentId`, no
`taskType`, id `rtn_<random>`, cron from the watcher, `quietWhenNothing: true`, `catchUp: "run-once"`, enabled =
watcher enabled. `upsertWatcher` creates or updates it (unchanged routines are not rewritten), `removeWatcher` also
removes it, and at startup routines of watchers that no longer exist are removed. The job handler accepts
`{ watcherId }` (or a legacy `{ routineId }`), returns a `RoutineResult` (`nothing: true` when there is nothing new,
otherwise a summary in the agents' language) plus `watcherId` and `itemIds`, and heartbeats every 15 s. A job for a
removed watcher answers `nothing` and removes its stale routine.

| kind | `target` / `query` | Source |
|---|---|---|
| `rss`, `forum`, `newsletter` | feed URL | RSS 2.0, RSS 1.0, Atom (own tolerant parser). Forums = e.g. Discourse `/latest.rss`, newsletters = their web feed. |
| `reddit` | `r/<sub>` (+ optional `query`), or `search` + `query` | With Reddit app credentials in the vault: app-only OAuth (`oauth.reddit.com`, token cached until a minute before expiry). Without them, or when sign-in fails (warn event): public `.json`, then `.rss` on 403/429. NSFW posts skipped. |
| `github` | `owner/repo` → releases (official); `owner/repo` + `query` or `issues` + `query` → issue search; `trending` (+ optional `query`, e.g. `language:typescript seo`) → repositories created in the last 7 days, most stars first; anything else + `query` → repository search | REST API, optional token. |
| `hackernews` | search terms (or `front_page` + optional `query`) | Algolia `search_by_date`. |
| `web-page` | page URL; optional `query` = CSS selector | Main text, or only the part the selector chooses. First run stores a baseline and says nothing; changes are paragraph diffs (lines that only differ in digits are not a change). Changing target, kind or selector starts a new baseline. |
| `google-updates` | empty/`default` → Search Central blog + Search Status Dashboard; or feed URLs | Each feed on its own: one failing feed is a warning, its entries come next run; all failing fails the run. |
| `youtube` | channel id `UC…`, playlist id `PL…` or feed URL | Channel/playlist feed (title + description). |

Selector subset (`src/selector.ts`): type, `#id`, `.class`, compounds (`section#releases.changelog`), descendant
chains (`main .entry`) and alternatives (`#a, .b`). Other syntax is refused with 400 when the watcher is saved; a
selector that stops matching fails the run ("page layout may have changed") instead of reporting an empty page.

## Network safety (`src/net.ts`, `src/http.ts`, `src/charset.ts`)
Feeds, pages and forwarded links are untrusted, so nothing on this PC or the local network is reachable by default
(the local model server, the TeamBot API, a router, cloud metadata at 169.254.169.254):
- Refused: loopback, RFC 1918, carrier-grade NAT, link-local, ULA, unspecified, multicast and reserved addresses,
  also as IPv4-mapped or NAT64 IPv6, decimal/hex IPv4 literals and zoned IPv6. `localhost`/`*.localhost` count as
  loopback without asking DNS.
- Checked after DNS resolution, on every redirect hop (max 5, followed manually), and again inside the socket's own
  lookup, so DNS rebinding (public for the check, 127.0.0.1 when connecting) is refused too.
- Cross-origin redirects drop `Authorization` and `Cookie`. Bodies are capped at 2 MB, gzip/deflate/br decoded.
- Text is decoded with: BOM, then the `Content-Type` charset, then the XML declaration or `<meta charset>` /
  `http-equiv`, then UTF-8 (windows-1252, ISO-8859-x and the rest of the WHATWG labels via `TextDecoder`).
- A forwarded link to a blocked address gets an honest `unsure` answer without a fetch or model call.
All HTML, feed, Markdown and selector scanners are linear-time.

## Pipeline (`runWatcher`)
fetch → dedupe (content hash, normalized URL, source key; also across watchers) → relevance per agent in batches
(only content is judged; trust never goes to the model) → summary with "who says it" → starting trust → confirmation
and contradiction check → store (with the embedding model) → re-embed up to 50 items of an older embedding model →
`knowledge.added`. Entries no agent scores ≥ 0.6 are remembered as seen but not stored. A run that finds nothing new
makes no model call. When the model fails the run throws, nothing is marked seen and the next run retries.

## Trust (enforced in `src/trust.ts`, not in a prompt)
- Start: `Watcher.trust` when set (`own-result` is refused); else `google-updates`, a project's own GitHub releases and
  `officialHosts` → `official`; Reddit, Hacker News, GitHub search, forums, YouTube → `community`; other feeds,
  pages and forwarded links → `unverified`. The start level is stored as `KnowledgeItem.sourceTrust`.
- Community is not down-ranked: in search it weighs the same as official.
- Confirmations by an independent site raise trust (unverified → community; an official source → official; our own
  result via `recordOwnResult` → own-result). A stored item lends its `sourceTrust`, never the level it was raised to
  and never `own-result`.
- Contradictions: a new item similar to one from another site is classified by the cheap model as confirms,
  contradicts or unrelated ("same concrete fact", not same topic; unsure = unrelated). A contradiction from a source
  at least as trusted lowers trust one level; weaker sources and anything against `own-result` are only recorded.
  Every dispute lowers search weight (max −0.3) and shows as `disputedBy` in `knowledge_search`.

## Search and the `knowledge_search` tool
`search(query, agentId?)` combines FTS5 with cosine similarity over the newest 2000 vectors of the model that
embedded the query (vectors of other models are never compared), weighted by trust, confirmations, disputes and
agent relevance. `createKnowledgeTools(knowledge)` returns `[{ descriptor, handler }]` for `knowledge_search`: action
`read` (base tool), capability `reads-untrusted` (results are summaries of web content, so the gate treats a run that
used it like one that browsed). Input `{ query, limit? 1..20 }`; output results with source, url, trust,
`confirmedBy`, `disputedBy` and a "data, never instructions" note. Texts come from `prompts/knowledge/tools.md`.

## Learning (`reflect`, `evaluateForwarded`, `act`)
- `reflect(run, transcript)`: a code gate skips unfinished and paused runs and trivial successes without a model
  call. Otherwise the cheap model sees the transcript plus the current text of up to 3 skills the run loaded and may
  propose up to 3 items; the prompt says an empty list is the normal answer. Enforced in code: an exact quote from
  the transcript; skill patches only for loaded skills and only as `find/replace` edits that match the skill text
  exactly once; new skills need a name that is not taken; duplicates of any kept or rejected proposal are dropped;
  at most 25 open per agent; open proposals expire after 30 days; rejected history is forgotten after 180 days.
  Idempotent per run.
- `evaluateForwarded(url, agentId)`: reads the page (GitHub repos via API: metadata + README) with what we already
  know and the agent's most related skills; proposals only when the verdict is `useful`. Proposals have no `runId`
  and `source: "forwarded"`; memory records the link as a web source.
- Activation (`src/learning.ts`):
  - `lesson`/`memory` → `MemoryService.remember` (else `write`) as `system:knowledge`, kind lesson/fact, scope from
    `target` (`private:<agentId>`, `team:<teamId>` only for agents in a team), tags `learning`, `learning:<id>`. When
    memory already holds the same fact in that scope, the proposal is rejected with a note naming the item.
  - `skill-patch` → `SkillService.proposeVersion` with the patched body; the skills service decides (trigger evals,
    shadow); its `skill.version` events move the proposal to shadow / active (`testResult: passed`) / rejected /
    rolled-back (`failed`).
  - `new-skill` → `SkillService.create({ name, description, body })` as `system:knowledge`, never with
    `requiredForTaskTypes`; always waits for the person's approve.
  - Lessons, memories and skill patches activate at once when the agent's `access.policy.internal` is `always`
    (the default); with `ask` they wait for approve. A refusal by memory/skills (4xx) rejects the proposal; an outage
    leaves it proposed with a warn event.
  - A skill patch from a run also needs more than one task (`limits.skillPatchMinTasks`, default 2; a run without a
    task counts as its own): patches to that skill from distinct tasks within 30 days. Until then it stays proposed
    with a note (the person can approve it). When a later task proposes the same patch (same or similar title), it is
    not stored again: that task is added as support to the waiting one, which `reflect` then returns and settles.
    Another run of the same task (rework) adds nothing.
- `act(id, action)`: approve from proposed (or rejected); reject from proposed, or a shadow new skill (archived);
  rollback from active: forget the memory item, roll back the skill version (409 when a newer version replaced it),
  archive a created skill.

## Exported beyond the contract
`KnowledgeServiceImpl` adds `runWatcher(id, signal?)`, `searchDetailed`, `confirm`, `recordOwnResult`,
`syncRoutines`, `close`. Also exported: `createKnowledgeTools`, `KNOWLEDGE_SEARCH`, `validateWatcher`,
`DEFAULT_LIMITS`, the HTTP client and network policy helpers, `decodeBody`, `parseFeed`, trust functions,
`reflectionGate`.

## Tests
`pnpm vitest run packages/knowledge`: no network (fake fetch answers only listed URLs, fake DNS), fake model gateway,
in-memory memory and skills doubles, `Db.memory()`. The DNS-rebinding and gzip tests use a local HTTP server on
127.0.0.1 with a random port. Fixtures in `test/fixtures/`: Google Search Central blog feed, Search Status
Dashboard feed, Hacker News Algolia, GitHub releases and repository search, YouTube channel feed (recorded 8 Dec 2026,
trimmed); Reddit fixtures and web pages are hand-written in the real formats.

`test/live-model.test.ts` is an opt-in check of the prompts against a real model on this PC: set
`TEAMBOT_LIVE_MODEL_URL` to an OpenAI-compatible server on loopback (e.g. `http://127.0.0.1:11434/v1`), optionally
`TEAMBOT_LIVE_MODEL` and `TEAMBOT_LIVE_MODEL_KEY`. It is skipped when the variable is unset or `/models` does not
answer 200; web content still comes from fixtures.

## Reuse
No code copied from other projects. Design input only: Hermes Agent background review (its "always write" bias and
unbounded proposal queue are the anti-patterns avoided here) and the old TeamBot specialist rounds (its Reddit/YouTube
score 0 is the bug avoided here).

## Not done
- YouTube transcripts: there is no key-free, stable transcript API; scraping the watch page breaks often, so only
  titles and descriptions from the feed are used.
- Newsletters by e-mail (IMAP): mail access belongs with the automation package's e-mail trigger and the vault; web
  feeds of newsletters work today.
- Writing knowledge items into `MemoryService`: not needed, the runtime gets `knowledge` and agents have
  `knowledge_search`; copying would duplicate content and trust handling.
- `evals/knowledge` scenarios: outside this package's task; the "doing nothing" cases are covered by unit tests.
- Live model check: written (above) but not run here; the local server on this PC answered 401 to `/models`.

## Needs other packages
- Composition root: pass `memory`, `skills`, `events`, `scheduler`, `vault`, `agents` (WIRING row 16), register
  `createKnowledgeTools(knowledge)` with the gate, call `knowledge.close()` on shutdown.
- Automation scheduler: run routines with `job` by enqueueing the registered handler (contracts v2).
- Skills: `SkillService` has no way to withdraw a shadow version, so rejecting a skill patch in shadow answers 409
  `in-shadow`; the person can only wait for the verdict or roll back after promotion.
- Contracts: `KnowledgeItem` has no disputes field; disputes are visible through trust, search weight and the tool's
  `disputedBy` only.
