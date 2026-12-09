# skills (createSkillService, createSkillTools) - integration v2

## Change for contracts v2
- `load(skillId, runId, agentId?)` publishes `run.skill.loaded` with runId and agentId.
- New contract methods: `body(skillId)` (view, no load recorded), `loadsForRun(runId)`,
  `recordOutcome(runId, outcome)` (idempotent per run; succeeded/nothing-needed = success, failed/partially =
  failure, anything else not counted), `create(input, actor)`, `act(skillId, SkillAction)`.
- `CreateSkillInput`: only person actors may set `requiredForTaskTypes` (`isPersonActor`); the learning loop
  (`system:knowledge`) cannot make a skill mandatory.
- Scan findings carry `severity`, `ruleId`, `description` (delete the local `ScanFinding`).
- `SkillMeta.supersededBy` after a merge. Publish `skill.version` events (proposed, shadow, promoted, rejected,
  rolled-back, restored) instead of `system` events.
- `embed` returns `Embeddings`; store the model with the vectors and use `kind: "query"` for the offer search.
- Tools: `skill_load`, `skill_read` (read) and `skill_feedback` (internal), all base.
- `curate()` runs as the system job `skills.curate`; `refresh()`, versions and proposals stay on
  `TeamBotSkillService`. Built-in skills come from `<resourcesDir>/skills` passed as `builtinDir`.

## Finish in-package
- Negative `skill_feedback` on a shadow version stops the shadow early.
- `feedback()` refuses unknown skill ids (ServiceError 404), not only the tool path.
- Serialize concurrent `install()` of the same skill.
- System messages and errors shown to people go through i18n.
