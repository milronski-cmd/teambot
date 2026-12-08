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

Skills are read from the built-in folder `skills/` at the repo root (read-only; 4 starter skills:
`seo-audit`, `keyword-research`, `domain-choice`, `weekly-report`) and from `TEAMBOT_HOME/skills`.
A skill in `TEAMBOT_HOME/skills` overrides a built-in one with the same name; when a built-in skill gets a new
version, it is copied there first, so the repo is never written to.

## Use

```ts
import { createSkillService, createSkillTools } from "@teambot/skills";

const skills = createSkillService({ db, bus, models, tools: gate, scheduler, agents: registry, notifier });
const offer = await skills.offer(agent, { type: task.type, text: task.goal });   // required + fixed + top-3
const index = skills.indexText(offer);                                           // level 1, for the system prompt
for (const t of createSkillTools(skills)) gate.register(t.descriptor, t.handler);  // skill_load / skill_read / skill_feedback
skills.assertRequiredLoaded(task.type, runId);   // engine: { ok: false, missing } blocks the start
skills.recordOutcome(runId, succeeded);          // engine: task result per run (run.finished events are also picked up)
await skills.curate();                           // curator routine
```

### Deps (one object; only `db` is required)

| Dep | Contract | Used for | Without it |
|---|---|---|---|
| `db` | `Db` (`@teambot/store`) | all state (namespace `skills`) | required |
| `bus` | `EventBus` | `run.skill.loaded`, `skill.feedback`, `system` events; listens to `run.finished` | no events, outcomes only via `recordOutcome` |
| `models` | `ModelGateway` | `embed()` for the router, trigger evals and duplicate detection; `generate()` (role `cheap`) only for opt-in auto-merge | TF-IDF fallback (cannot match across languages) |
| `tools` | `Pick<ToolGate, "toolsFor">` | hide skills whose `requiresTools` the agent lacks | nothing hidden |
| `scheduler` | `Pick<Scheduler, "routines">` | curate(): skills a routine uses are never archived | curate() archives nothing |
| `agents` | `Pick<AgentRegistry, "list">` | curate(): skills in an agent's fixed set are never archived | curate() archives nothing |
| `notifier` | `Notifier` | rollback (important-change), security review of a proposal (needs-you), curation summary (summary) | silent |
| `home` | path | data home, default `TEAMBOT_HOME` or `~/.teambot` | |
| `builtinDir`, `promptsDir` | path | default `<repo>/skills`, `<repo>/prompts/skills` | |
| `fetch` | `typeof fetch` | install() from GitHub/URL | `globalThis.fetch` |
| `locale` | `"nl" \| "en"` | notification texts (`i18n/*.json`) | `nl` |
| `now`, `options` | | clock and tuning (`DEFAULT_OPTIONS` in `src/types.ts`) | |

## What it does

- **Progressive disclosure** (Hermes): `indexText(offer)` → `load()` returns the body and lists the skill's files →
  `readReference()` returns one file (path-checked, only under the support folders).
- **Router** (`offer`): required skills for the task type + the agent's fixed set + the top-3 others by embedding
  search over the full skill text (body + `references/*.md`, chunked, best chunk counts). Chunk vectors are cached in
  SQLite by text hash and model. Below a score floor nothing is suggested.
- **Trace-based use**: `load(skillId, runId)` stores the load (one row per run and skill) and publishes
  `run.skill.loaded`; `assertRequiredLoaded` reads that table, never what the agent says.
- **Feedback and stats**: `feedback()` (also as the `skill_feedback` agent tool), `recordOutcome()`, and `stats()` per
  skill and version (loads, runs succeeded/failed, feedback by verdict, last use).
- **Install** from a folder/file, an https URL or GitHub (`owner/repo/path@ref` or a github.com URL). GitHub installs
  are pinned to the resolved commit SHA, others to a content hash. Every install is scanned: `block` (any critical
  finding) is not installed, `warn` (high) is installed in `quarantine` (not offered or loadable until the user sets it
  active; skills from a few official repos are exempt), `clean` is active. User-dropped folders in
  `TEAMBOT_HOME/skills` are scanned too and quarantined on `block`.
- **Scanner**: Hermes' skills_guard rules ported to TypeScript, plus Windows/PowerShell rules (drive deletes,
  `iex (iwr …)`, encoded commands, Defender tampering, credential stores, autostart) and TeamBot-vault access.
  Several ported patterns backtrack quadratically, so lines longer than 4096 characters are matched in overlapping
  windows and reported as `long_line` (medium); a hostile skill cannot stall the server during install.
- **Versions**: every change is a version row with author and rationale; `versions()`, `diff()` (unified),
  `restore()`, `promote()`. A proposal may change the description and body; `metadata.teambot` (required task types,
  tools, pinned, trigger evals) always comes from the active version, so an agent cannot drop a requirement or edit
  the tests it is judged by. `proposeVersion()` rejects a change that introduces a critical scan finding, grows beyond
  64 KB, or passes fewer trigger evals than the current version; a change that introduces a high finding, or any change
  to a pinned skill, waits for the user as `proposed`. Otherwise it runs as **shadow**: half of the runs (by run id)
  get the new version; after `shadowMinRuns` outcomes for both it is promoted when its success rate is equal or better,
  else rejected. Any other new active version (install update, disk edit, restore, promote, merge) ends a running
  shadow and probation, so an old shadow can never undo it. A promoted version is on probation and is rolled back automatically (with a notification) when its
  success rate drops more than `regressionMargin` below the old one. Pinned skills are never changed automatically.
- **Curation** (`curate()`): archives agent-created or installed skills without a load in `archiveAfterDays`, but never
  pinned, built-in or user-written skills, skills required by a task type, skills in any agent's fixed set, skills a
  routine names or whose task type needs them, or skills with a shadow/probation running; without `scheduler` and
  `agents` it archives nothing. It proposes merges of near-duplicates (embedding similarity) and improvements for skills
  with mostly negative feedback or failing runs; proposals are capped, deduplicated and expire. A merge is applied only
  through `applyMerge()` after verification: no new security findings and every `should`/`shouldNot` trigger of both
  skills passes against the merged skill. The absorbed skill is archived with `supersededBy`, so loads, offers and
  agents that name it reach the merged skill. Auto-merge by a model is opt-in (`autoMerge`, at most
  `maxMergesPerRun` model calls per run). A run with nothing to do returns zeros and stays silent.
- **Trigger evals**: `evalTriggers(skillId)` runs `triggers.should` / `shouldNot` through the same router.

## Reused

Ported from Hermes Agent (MIT): `tools/skills_guard.py`, `tools/skill_manager_scan.py`,
`tools/skills_ast_audit.py` (as regex hints), `agent/skill_utils.py`, `agent/curator.py`, `tools/skill_usage.py`,
`tools/skills_tool.py`. Details in `THIRD_PARTY_NOTICES.md`. Avoided Hermes curator bugs: archiving skills in use
(#29912), merges that break dependants (#26326), runaway curator cost (#44771), unbounded proposal queues (#75130).

## Nog niet gedaan

- No skills.sh / ClawHub / LobeHub sources; `install()` takes `github`, `url` (one SKILL.md) and `file` (folder or
  file). Zip archives are not supported. A GitHub token is not used (60 unauthenticated API calls per hour).
- Updating an installed skill replaces the whole folder; only SKILL.md is kept in the version history, not
  `references/` or `scripts/`.
- When a built-in skill was changed (copied to `TEAMBOT_HOME/skills`), later updates of that built-in in the repo are
  not merged into the copy.
- Shadow evaluation uses run outcomes only; negative `skill_feedback` on a shadow version does not stop it early.
- No file watcher: call `refresh()` after editing skill folders outside the service.
- The scanner is regex-based (like Hermes): no Python/JS AST audit, no shell-word parsing for continued lines, no
  Python encoding-cookie views. Low/medium findings are informational and do not change the verdict.
- Inside a line longer than 4096 characters, a pattern match spanning more than 1024 characters can be missed (the
  line is reported as `long_line`).
- `requiresTools` is matched on exact tool ids from `ToolGate.toolsFor()`; no wildcards.
- The "skill explorer" routine (search GitHub/skills.sh for better skills, plan 8.3) is not here.
- Contract additions this package needs are listed in the final report (`CONTRACT-PROPOSAL` markers in `src/`).
