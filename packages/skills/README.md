# @teambot/skills

Implements `SkillService` (`packages/contracts/src/services.ts`): skills in the open Agent Skills format
(a folder with `SKILL.md`: front matter `name` + `description`, Markdown body, optional `references/`,
`scripts/`, `assets/`, `templates/`). TeamBot's own fields live under `metadata.teambot` in the front matter:

```yaml
metadata:
  teambot:
    requiredForTaskTypes: [seo-audit]   # the engine blocks a task of this type until the skill is loaded
    requiresTools: [browser]            # hidden from agents that lack the tool
    pinned: false                       # pinned skills are never changed automatically
    triggers:                           # trigger evals: must / must not be suggested for these requests
      should: ["Doe een SEO-audit van mijn website"]
      shouldNot: ["Plan a meeting next week"]
```

Skills are read from the built-in folder (`builtinDir` = `<resourcesDir>/skills`, read-only; 4 starter skills:
`seo-audit`, `keyword-research`, `domain-choice`, `weekly-report`) and from `<home>/skills`.
A skill in `<home>/skills` overrides a built-in one with the same name; when a built-in skill gets a new
version, it is copied there first, so the built-in folder is never written to.

## Use

Wired by the composition root (`docs/WIRING.md`):

```ts
import { createSkillService, createSkillTools } from "@teambot/skills";

const skills = createSkillService({
  db, bus, models, tools: gate, scheduler, agents: registry, notifier: fwd.notifier,
  home, builtinDir: join(resourcesDir, "skills"), promptsDir: join(resourcesDir, "prompts", "skills"),
});
for (const t of createSkillTools(skills, { locale })) gate.register(t.descriptor, t.handler, t); // skill_load / skill_read / skill_feedback
const stopWatching = skills.watch();                // optional: pick up folders edited while TeamBot runs
// system job JOB_KIND.skillsCurate → skills.curate()
// shutdown → skills.close()

// engine, per task:
const offer = await skills.offer(agent, { type: task.type, text: task.goal });   // required + fixed + top-3
const index = skills.indexText(offer);                                           // level 1, for the system prompt
skills.assertRequiredLoaded(task.type, runId);       // { ok: false, missing } blocks the start
run.skillsLoaded = skills.loadsForRun(runId);
skills.recordOutcome(runId, report.outcome);         // or "stopped"; idempotent per run
```

`createSkillService` calls `refresh()` once itself.

### Deps (one object; `db` and `home` are required)

| Dep | Contract | Used for | Without it |
|---|---|---|---|
| `db` | `Db` (`@teambot/store`) | all state (namespace `skills`) | required |
| `home` | path | data home; skills live in `<home>/skills`. Packages never read `TEAMBOT_*` env vars | required |
| `bus` | `EventBus` | `run.skill.loaded`, `skill.version`, `skill.feedback`, `system` events; listens to `run.finished` as a fallback for `recordOutcome` | no events |
| `models` | `ModelGateway` | `embed()` (`kind: "query"` / `"passage"`) for the router, trigger evals and duplicate detection; `generate()` (role `cheap`) only for opt-in auto-merge | word-overlap fallback (cannot match across languages) |
| `tools` | `Pick<ToolGate, "toolsFor">` | hide skills whose `requiresTools` the agent lacks | nothing hidden |
| `scheduler` | `Pick<Scheduler, "routines">` | curate(): skills a routine uses (name, instruction, task type or job payload) are never archived | curate() archives nothing |
| `agents` | `Pick<AgentRegistry, "list">` | curate(): skills in an agent's fixed set are never archived | curate() archives nothing |
| `notifier` | `Pick<Notifier, "notify">` | rollback (important-change), quarantine and security review (needs-you), curation summary and pinned built-in updates (summary) | silent |
| `builtinDir`, `promptsDir` | path | default `<repo>/skills`, `<repo>/prompts/skills` (for tests and dev) | |
| `fetch` | `typeof fetch` | install(), searchCatalog(), compareCandidate() | `globalThis.fetch` |
| `githubToken` | `() => string \| undefined \| Promise<…>` | `Authorization: Bearer` for api.github.com and raw.githubusercontent.com only (5000 instead of 60 API calls per hour) | unauthenticated |
| `locale` | `"nl" \| "en"` or a getter | notifications, version notes, `system` events and `ServiceError` messages (`i18n/*.json`); wire passes a getter of Settings.locale | `nl` |
| `now`, `options` | `Clock`, `Partial<SkillServiceOptions>` | clock and tuning (`DEFAULT_OPTIONS` in `src/types.ts`) | `systemClock` |

Errors are `ServiceError(code, status, message)`: 400 invalid input, 404 unknown skill/version/file, 409 state
conflicts (pinned, inactive, nothing to promote or roll back, name taken), 413 too large, 424 source unreachable,
429 source rate limit.

## What it does

- **Progressive disclosure** (Hermes): `indexText(offer)` → `load()` returns the body and lists the skill's files →
  `readReference()` returns one file (path-checked, only under the support folders). With a `runId` (the
  `skill_read` tool passes it) the file comes from the version that run loaded, so a shadow version and the active
  one each see their own files. `body(skillId)` returns the active body without recording a load.
- **Router** (`offer`): required skills for the task type + the agent's fixed set + the top-3 others by embedding
  search over the full skill text (body + `references/*.md`, chunked, best chunk counts). Chunks are embedded with
  `kind: "passage"`, the task with `kind: "query"`; vectors are cached in SQLite by text hash and the model the
  provider reports, and only vectors of one model are compared (a model change re-embeds; a change in the middle of
  a request falls back to word overlap). Below a score floor nothing is suggested.
- **Trace-based use**: `load(skillId, runId, agentId?)` stores the load (one row per run and skill) and is the only
  publisher of `run.skill.loaded`; `assertRequiredLoaded` and `loadsForRun` read that table, never what the agent says.
- **Outcomes**: `recordOutcome(runId, outcome)` counts `succeeded` and `nothing-needed` as success, `failed` and
  `partially` as failure and ignores the rest (`stopped`, `ask-user`, …); the first call per run wins. Runs that
  were `interrupted` by a restart never count.
- **Feedback and stats**: `feedback()` (also the `skill_feedback` agent tool) refuses unknown skills and versions;
  `stats()` per skill and version (loads, runs succeeded/failed, feedback by verdict, last use).
- **Person actions**: `act(skillId, action)`: `enable` (also releases a quarantine), `disable`, `archive`, `pin`,
  `unpin`, `promote` (activate the shadow or waiting proposal now), `rollback` (back to the version that was active
  before the current one). `create(input, actor)`: only a person actor (`isPersonActor`) may set
  `requiredForTaskTypes`; agents and the learning loop (`system:knowledge`) cannot make a skill mandatory.
- **Install** from a folder, a `.zip` or a single `.md` file; an https URL (SKILL.md or `.zip`); GitHub
  (`owner/repo/path@ref` or a github.com URL); skills.sh pages (`https://skills.sh/<owner>/<repo>/<skill>`, resolved
  to the GitHub folder); and ClawHub (`https://clawhub.ai/<owner>/skills/<slug>`, `clawhub/<slug>`). GitHub and
  skills.sh installs are pinned to the commit SHA, ClawHub to `<version>@sha256:<digest>`, others to a content hash.
  Reinstalling the same pin downloads nothing and adds no version; installs of one source and writes to one skill are
  serialised. Archives are read in memory with limits checked before inflating (entries, declared sizes, CRC), and
  paths that leave the folder, links, ZIP64 and encrypted archives are refused. Trust: GitHub/skills.sh repos in
  `trustedRepos` are `official`, other repos and ClawHub `community`, URLs and files `unverified`.
- **Scan on every way in**: `block` (any critical finding) is not installed, `warn` (high) is installed in
  `quarantine` (not offered or loadable until the person enables it; `official` sources are exempt), `clean` is
  active. Folders dropped or edited by hand in `<home>/skills` are scanned at refresh and quarantined on `warn` or
  `block`, with a needs-you notification.
- **Scanner**: Hermes' skills_guard rules ported to TypeScript, plus Windows/PowerShell rules (drive deletes,
  `iex (iwr …)`, encoded commands, Defender tampering, credential stores, autostart) and TeamBot-vault access, plus
  the dynamic-loading audit of Hermes' skills_ast_audit on a token stream for Python and JavaScript files and fenced
  code blocks in Markdown (comments and strings are skipped; computed `exec`/`eval`/`new Function` are high, the
  other hints low). Several ported patterns backtrack quadratically, so lines longer than 4096 characters are matched
  in overlapping windows and reported as `long_line` (medium).
- **Versions**: every change is a version row with author, rationale and a snapshot of the support files
  (content-addressed blobs, so unchanged files are stored once); `versions()` lists the files, `diff()` (unified),
  `restore()` and rollbacks bring files back too. Edits on disk (SKILL.md or any support file) become a new version.
  A proposal may change the description and body; `metadata.teambot` (required task types, tools, pinned, trigger
  evals) always comes from the active version. `proposeVersion()` refuses a body over 64 KB (413), rejects a change
  that introduces a critical scan finding or passes fewer trigger evals than the current version; a change with a
  high finding, or any change to a pinned skill, waits for the person as `proposed`. Otherwise it runs as **shadow**:
  half of the runs (by run id) get the new version. After `shadowMinRuns` outcomes for both it is promoted when its
  success rate is equal or better; it is rejected only when a one-sided two-proportion z-test says it is worse
  (`shadowRejectZ`, default 1.28 ≈ 90 %) or after `shadowMaxRuns` each without a decision. Negative feedback stops a
  shadow early: at least `shadowStopNegatives` distinct runs reported a problem, more than reported it worked, and a
  larger share of its runs than of the active version's. Any other new active version ends a running shadow and
  probation. A promoted version is on probation and is rolled back automatically (with a notification) when its
  success rate drops more than `regressionMargin` below the old one. Pinned skills are never changed automatically.
  Every state change publishes `skill.version` (`proposed`, `shadow`, `promoted`, `rejected`, `rolled-back`,
  `restored`).
- **Built-in updates**: once a built-in skill has a local copy (it got a new version), a changed built-in folder (a
  TeamBot update) is added as a shadow next to the local version, so outcomes decide; for a pinned skill it waits as
  `proposed` and the person gets a summary notification.
- **Curation** (`curate()`, system job `skills.curate`): archives agent-created or installed skills without a load in
  `archiveAfterDays`, but never pinned, built-in or user-written skills, skills required by a task type, skills in any
  agent's fixed set, skills a routine names (also inside its job payload) or whose task type needs them, or skills
  with a shadow/probation running; without `scheduler` and `agents` it archives nothing. It proposes merges of
  near-duplicates (embedding similarity) and improvements for skills with mostly negative feedback or failing runs;
  proposals are capped, deduplicated and expire. A merge is applied only through `applyMerge()` after verification:
  no new security findings and every `should`/`shouldNot` trigger of both skills passes against the merged skill. The
  merged version keeps the keeper's files plus the absorbed skill's files that do not collide. The absorbed skill is
  archived with `supersededBy` (in its `SkillMeta`), so loads, offers and agents that name it reach the merged skill.
  Auto-merge by a model is opt-in (`autoMerge`, at most `maxMergesPerRun` model calls per run). Retention: loads,
  outcomes, feedback, scans (except the newest per skill), expired/applied proposals and rejected/replaced versions
  (never the newest row of a skill) older than `retentionDays` (365) are deleted, with their unused file blobs;
  dismissed proposals stay so they are not proposed again. A run with nothing to do returns zeros and stays silent.
- **Catalogs**: `searchCatalog(query)` searches skills.sh and ClawHub (a failing catalog is skipped).
  `compareCandidate(source, skillId)` fetches a candidate into a staging folder, scans it and runs the installed
  skill's trigger evals with the candidate in its place, without installing anything.
- **Trigger evals**: `evalTriggers(skillId)` runs `triggers.should` / `shouldNot` through the same router.
- **Watching**: `watch()` follows the built-in and home folders (`fs.watch`, recursive) and refreshes after
  `watchDebounceMs`; `close()` stops watchers and the `run.finished` subscription.

## Reused

Ported from Hermes Agent (MIT): `tools/skills_guard.py`, `tools/skill_manager_scan.py`, `tools/skills_ast_audit.py`
(token-based), `tools/skills_hub_skillssh.py`, `tools/skills_hub_clawhub.py`, `agent/skill_utils.py`,
`agent/curator.py`, `tools/skill_usage.py`, `tools/skills_tool.py`. Details in `THIRD_PARTY_NOTICES.md`. Avoided
Hermes curator bugs: archiving skills in use (#29912), merges that break dependants (#26326), runaway curator cost
(#44771), unbounded proposal queues (#75130).

## Nog niet gedaan

Needs another package or outside setup:

- **Skill explorer routine** (plan 8.3: periodically search catalogs for better versions of installed skills). The
  building blocks are here (`searchCatalog`, `compareCandidate`, `install`); scheduling it as a routine or system job
  and deciding what to do with a better candidate belongs to the composition root / knowledge.
- **GitHub token**: `githubToken` must be wired by the composition root from the vault; this package never reads
  secrets itself.
- **Eval suite** `evals/skills` (routing quality with a real embedding model, installs against real catalogs): `evals/`
  is outside this package. The unit tests use fake embeddings and a fake fetch only.
- **HTTP routes / UI** for `act`, versions, diff, proposals, catalog search and candidate comparison live in
  `apps/server` and `apps/web`.

Limits that stay:

- LobeHub is not a source: it has no documented public API for skill packages.
- The audit is token-based, not a real parser: it does not follow aliases (`e = eval; e(x)`) or code built across
  lines, and it covers Python and JavaScript/TypeScript only. No shell-word parsing for continued lines and no Python
  encoding-cookie views. Low/medium findings are informational and do not change the verdict.
- Inside a line longer than 4096 characters, a pattern match spanning more than 1024 characters can be missed (the
  line is reported as `long_line`).
- Version snapshots skip folders over the scanner limits (50 files, 5 MB); such versions keep only SKILL.md and read
  references from the folder on disk.
- `requiresTools` is matched on exact tool ids from `ToolGate.toolsFor()`; no wildcards.
- ZIP64 and encrypted archives are refused.
