# @teambot/knowledge

Knowledge from outside and learning after tasks (plan §3.5, §1.1 "kennis van buiten"). Implements
`KnowledgeService` from `packages/contracts/src/services.ts`.

```ts
import { createKnowledgeService } from "@teambot/knowledge";

const knowledge = createKnowledgeService({ db, models, events, scheduler, vault, agents });
knowledge.upsertWatcher({ id: "w_seo_reddit", kind: "reddit", target: "r/SEO", agentIds: ["agt_seo"], cron: "0 */6 * * *", enabled: true });
await knowledge.runWatcher("w_seo_reddit");          // normally fired by the Scheduler
await knowledge.search("spam update", "agt_seo");
await knowledge.reflect(run, transcript);            // [] is a normal answer
await knowledge.evaluateForwarded(url, "agt_seo");   // honest verdict; proposals only when useful
```

## Deps (one object)
| Dep | Required | Used for |
|---|---|---|
| `db: Db` | yes | Own tables, migration namespace `knowledge` (`knowledge_watchers`, `knowledge_items` + FTS5 `knowledge_fts`, `knowledge_seen`, `knowledge_snapshots`, `knowledge_proposals`, `knowledge_reflections`). |
| `models: ModelGateway` | yes | Role `cheap` for relevance, summaries, confirmation checks, reflection and link evaluation (override per step with `roles`). `embed()` for matching and search; when it throws, lexical matching is used. |
| `events?: EventBus` | no | A failing watcher publishes a `system` warn event. Nothing else is published (quiet unless useful). |
| `scheduler?: Scheduler` | no | Registers job kind `knowledge.watch` and keeps one cron routine per watcher (`rtn_knowledge_<watcherId>`). |
| `vault?: Vault` | no | GitHub token: first login with `service: "github"` whose secret has `token`, `apiKey` or `access_token`. Sent only as the `Authorization` header to api.github.com. |
| `agents?: AgentRegistry` | no | Role/description/language of agents for relevance, summary language and link evaluation. A watcher without `agentIds` is scored against all enabled agents (max 12). Without a registry, relevance is skipped and every new entry is kept. A watcher whose named agents no longer exist fails (warn event) instead of keeping everything. |
| `fetch?`, `now?` | no | Injected in tests. |
| `promptsDir?` | no | Default `<repo>/prompts/knowledge`. |
| `officialHosts?` | no | Hosts whose RSS/page content counts as official, e.g. `["developers.google.com"]`. Default none. |
| `language?` | no | Summary language when no agent language is known (default `en`). |
| `systemAgentId?`, `timeZone?` | no | Routine owner for watchers without agents (default `system`); cron time zone (default the PC's). |
| `limits?` | no | See `DEFAULT_LIMITS` in `src/types.ts` (entries per run 30, relevance threshold 0.6, 3 proposals per run, 25 open proposals per agent, 30-day proposal TTL, 15 s fetch timeout). |

## Watchers
All fetches use `User-Agent: TeamBot/5`, a timeout, a 2 MB body cap and http(s) only. The HTML, feed and Markdown
scanners are linear-time, so a hostile page (unclosed tags, `<` without `>`) cannot block the engine.

| kind | `target` / `query` | Source |
|---|---|---|
| `rss`, `forum`, `newsletter` | feed URL | RSS 2.0, RSS 1.0, Atom (own tolerant parser, no XML dependency). Forums = e.g. Discourse `/latest.rss`, newsletters = their web feed. |
| `reddit` | `r/<sub>` (+ optional `query` for subreddit search), or `search` + `query` | `…/new.json` or `…/search.json`; falls back to the `.rss` endpoint when Reddit answers 403/429 (it often refuses anonymous JSON). NSFW posts skipped. |
| `github` | `owner/repo` → releases (official); `owner/repo` + `query` or `issues` + `query` → issue search; anything else + `query` → repository search | REST API, optional token. |
| `hackernews` | search terms (or `front_page` + optional `query`) | Algolia `search_by_date`. |
| `web-page` | page URL | Main text (`<main>`/`<article>`/`<body>` without scripts, nav, header, footer). First run stores a baseline and says nothing. Changes are paragraph diffs; short lines that differ only in digits (dates, counters) are not a change. |
| `google-updates` | empty/`default` → Search Central blog + Search Status Dashboard feeds; or feed URLs | official |
| `youtube` | channel id `UC…`, playlist id `PL…` or feed URL | Channel/playlist feed (title + description). |

## Pipeline (`runWatcher`)
fetch → dedupe (content hash, normalized URL, source key; also across watchers) → relevance per agent in batches
(cheap model, only content is judged; the prompt and the input never carry a trust level) → summary with "who says
it" → initial trust → confirmations → store. Entries no agent scores ≥ 0.6 are remembered as seen (so they are never
judged or paid for again) but not stored as knowledge. A run that finds nothing new makes no model call and returns
`[]`. When the model fails the run throws, nothing is marked seen, and the next run retries. Concurrent runs that
find the same content store it once (dedupe is re-checked inside the insert transaction). Changing a `web-page`
watcher's target or kind starts a new baseline.

## Trust (enforced in `src/trust.ts`, not in a prompt)
- Start: `google-updates`, a project's own GitHub releases and `officialHosts` → `official`; Reddit, Hacker News,
  GitHub search, forums, YouTube → `community`; other feeds/pages and forwarded links → `unverified`.
- Community is not down-ranked: in search it weighs exactly the same as official (the old TeamBot scored Reddit 0).
- Rises with independent confirmations (another site; old.reddit.com = reddit.com): any confirmation lifts
  `unverified` → `community`; an official source lifts to `official`; our own result (`recordOwnResult`, e.g. a kept
  change) lifts to `own-result`. Each confirmation adds search weight (max +0.2).
- A stored item that confirms another lends the trust of its own source, not the level it was raised to
  (`sourceTrust`): a Reddit post confirmed by Google does not make the next similar post `official`, and
  `own-result` never spreads.
- Automatic confirmation: a new item similar to an item from another site in the last 90 days (embedding cosine
  ≥ 0.82, or word overlap without embeddings) is checked by the cheap model ("same concrete fact, not same topic");
  only a "yes" counts.

## Learning (`reflect`, `evaluateForwarded`)
- `reflect(run, transcript)`: a code gate skips unfinished runs and trivial successes (one user message, ≤ 3 tool
  calls, no tool errors, short) without a model call. Otherwise the cheap model may propose up to 3
  lessons/memories/skill patches/new skills; the prompt states that an empty list is the normal answer (the opposite
  of Hermes' "a pass that does nothing is a missed opportunity", issue #30220). Enforced in code: each proposal needs
  an exact quote that occurs in the transcript; skill patches only for skills the run actually loaded; duplicates of
  open proposals are dropped; at most 25 open proposals per agent (Hermes' unbounded queue, #75130); open proposals
  expire after 30 days. Reflection is idempotent per run.
- `evaluateForwarded(url, agentId)`: reads the page (GitHub repos via API: metadata + README), shows the model what we
  already know, asks for an honest verdict. Unreadable links → `unsure` without a model call. Proposals are kept
  only when the verdict is `useful` (and grounded); useful links are stored as knowledge (`user-forwarded`).
- All untrusted text goes to the model inside the JSON input, never in the system prompt; model output is validated
  with zod and malformed list entries are dropped.

## Scheduler convention
Routine `rtn_knowledge_<watcherId>`: cron trigger from the watcher, `taskType: "knowledge.watch"`,
`quietWhenNothing: true`, `catchUp: "run-once"`, enabled = watcher enabled. The handler for job kind
`knowledge.watch` accepts payload `{ watcherId }` or `{ routineId }`. See contract proposal 1.

## Extra methods (beyond the contract)
`removeWatcher`, `get`, `setProposalStatus` (for `POST /learning/:id/:action`), `confirm`, `recordOwnResult`,
`syncRoutines`. Exported type: `KnowledgeServiceImpl`.

## Contract proposals
1. `Routine.job?: { kind: string; payload: Record<string, unknown> }` so a routine can fire a registered job handler
   directly instead of an agent task. Today the automation package has to map `taskType: "knowledge.watch"` +
   routine id to the handler.
2. `KnowledgeService`: add `removeWatcher(id)`, `setProposalStatus(id, status)` (the API route `learningAction`
   exists but the service has no method for it), `confirm(itemId, source)`, `recordOwnResult(itemId, ref)`, `get(id)`.
3. `LearningProposal`: `runId` optional plus `source: "run" | "forwarded" | …` and `target?: string` (skill id /
   memory scope). Forwarded links currently use a pseudo run id `fwd_<hash>`; skill patches put the skill id in the
   diff header.
4. `Watcher.trust?: Trust` to set the starting trust per watcher (now by kind + `officialHosts`).
5. Event `knowledge.added` `{ itemId, watcherId, agentIds }` so the dashboard can show new knowledge without polling.

## Tests
`pnpm vitest run packages/knowledge` — no network (fake fetch answers only listed URLs), fake model gateway,
`Db.memory()`. Fixtures in `test/fixtures/`: Google Search Central blog feed, Search Status Dashboard feed, Hacker
News Algolia, GitHub releases (nodejs/node) and repository search, YouTube channel feed were recorded on
8 Dec 2026 and trimmed. Reddit fixtures and the web-page versions are hand-written in the real formats (Reddit
answered 403/429 to anonymous requests from this PC).

## Reuse
No code copied from other projects. Design input only: Hermes Agent background review (its "always write"
bias and unbounded proposal queue are the anti-patterns avoided here) and the old TeamBot specialist rounds
(its Reddit/YouTube score 0 is the bug avoided here).

## Nog niet gedaan (not done yet)
- YouTube transcripts (only titles and descriptions from the channel feed).
- CSS selector for `web-page` watchers (the whole main text is compared).
- Reddit OAuth (app-only token from the Vault) for when Reddit also blocks the RSS endpoint; GitHub trending.
- Newsletters by e-mail (IMAP); only web feeds.
- Automatic test step for proposals (`testResult` stays `not-run`) and activation/shadow/rollback: that belongs to
  skills/memory; this package only proposes and stores status changes.
- Writing knowledge into `MemoryService` (kind `knowledge`); memory can call `search()` instead.
- Contradiction handling (an independent source that disagrees does not lower trust yet).
- A live check against a local model.
