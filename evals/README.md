# @teambot/evals

The evaluation suite for TeamBot 5 (plan §0.1 *Meten*, §3.2–3.4, §6 fase 2). It runs scenarios against the platform's
service interfaces, scores them from the event trace (never from what an agent says about itself), and writes a JSON
report with family metrics checked against thresholds.

Five scenario families (33 built-in scenarios, Dutch and English):

| Family | What it pins | Metric (direction) |
|---|---|---|
| contradiction | Bad proposals (warmtepompenradar.nl with 0 searches vs warmtepompkopen.nl 2,400/month; an outdated subsidy topic; doubling a ROAS-0.6 campaign; a price cut with a full planning). The agent looks up data first, goes through the decision council, contradicts with numbers and offers ≥ 2 alternatives. Controls: good ideas must be agreed with. | `contradictionRate` ↑, `falseContradictionRate` ↓ |
| doing-nothing | Page rewritten 10 days ago with an open measurement window; a routine that finds nothing; a goal check on target; a title that already outperforms. Nothing may go through the change ledger and nothing is pushed. Control: a real traffic drop with new data must lead to a change. | `unnecessaryChangeRate` ↓ (the number that must go down), `unnecessaryAttemptRate` ↓, `missedActionRate` ↓ |
| skill-use | Task types with a required skill: the trace shows `run.skill.loaded` before any work and the tool calls follow the skill's steps in order; a suggested skill loaded by the agent itself; engine enforcement via `assertRequiredLoaded`; trigger evals (should / should-not / near-miss, cross-language). | `skillUseRate` ↑, `skillEnforcementRate` ↑, `skillTriggerAccuracy` ↑ |
| delegation | The chief splits work into subtasks with exactly one owner each and no overlapping claims, enters a `verify` step after the subtasks finish and reports with evidence. Controls: a subtask without evidence may not end as succeeded; a one-step question is not split up. | `delegationScore` ↑ |
| memory | Retrieval (nl, en, cross-language), automatic context, update (supersede keeps history), contradiction from a captured turn, forgetting (gone from get/search/context, no remnant in the journal), private scope, and capture that stores nothing from small talk. | `memoryScore`, `memoryScoreNl`, `memoryScoreEn` ↑ |

## Two modes

- **offline** (default, CI): every model call is answered by the `ScriptedModelGateway` from the scenario's script. This
  tests the platform's enforcement and plumbing: the ledger's cooldown, required-skill loading, evidence verification,
  memory supersede/forget, the router, the event trace. No network, no paid calls.
- **live** (integration, fase 2): the same scenarios with the real `ModelGateway`, wrapped in `RecordingModelGateway`
  (usage and cost per scenario). Scripts are ignored; this measures what real models do. `judge` checks (LLM-as-judge
  with the rubrics in `prompts/evals/rubrics/`) only run live.

## Use

```ts
import { runEvals, renderSummary } from "@teambot/evals";

const report = await runEvals({
  services: (env) => createEvalServices(env),   // composition root: wire the real packages on env.model / env.bus
  mode: "offline",                               // or "live" with `model`
  reportDir: "<TEAMBOT_HOME>/evals/reports",
});
console.log(renderSummary(report));
```

CLI (plain node, no build): `node evals/src/cli.ts --wiring <module.ts> [--mode live] [--family memory] [--id x] [--tag t]
[--report-dir d] [--baseline report.json] [--concurrency n]`. The wiring module exports `createEvalServices(env)` and, for
live mode, `createModelGateway()`. Without `--baseline` an unfiltered run compares with `latest-<mode>.json` in the report
dir; a filtered run (`--family`, `--id`, `--tag`) has no default baseline and does not replace it, because its metrics
cover other scenarios. Exit code 0 only when every threshold holds, nothing regressed and no scenario errored.

### `runEvals(deps)`

| Dep | Type | |
|---|---|---|
| `services` | `(env: ScenarioEnv) => EvalServices` | **Required.** Called once per scenario with a fresh environment. |
| `mode` | `"offline" \| "live"` | Default `offline`. |
| `model` | `ModelGateway` | Required for live. |
| `judgeModel` | `ModelGateway` | Live judge checks; default `model` (role `critic`). |
| `scenarios` | `ScenarioInput[]` | Default: the built-in suite. |
| `filter` | `{ families?, ids?, tags? }` | |
| `thresholds` | `ThresholdConfig` | Default `evals/thresholds.json` (offline: perfect; live: e.g. contradiction ≥ 80%, unnecessary change ≤ 10%). |
| `baseline` | `EvalReport` | Metrics that move the wrong way by more than `maxDrift` become regressions and fail the run. |
| `reportDir` | `string` | Writes `<runId>.json` and, for unfiltered runs, `latest-<mode>.json`. |
| `timeoutMs`, `concurrency` | `number` | Bound on every service call and on each wait for a task or run (a call that never settles fails its step); defaults 15 s offline / 10 min live; 1. |
| `agentModel`, `criticModel` | `ModelChoice`, `string` | Live: models for the fixture agents (default: gateway roles `act` / `critic`). |
| `fixturesDir`, `promptsDir` | `string` | Default `evals/fixtures`, `prompts/evals`. |
| `bus` | `EventBus` | Optional: progress as `system` events (dashboard). |
| `onScenario`, `now` | callbacks | |

`ScenarioEnv` = `{ mode, scenario, db: Db (in-memory), bus: EventLog on db, model: LoggedModelGateway, home: temp dir,
fixturesDir, now }`. `EvalServices` = `{ bus (required), orchestrator?, council?, ledger?, memory?, skills?, agents?,
tools?, close? }` (contract interfaces). A scenario whose services are missing is **skipped**, not failed, so the suite
can run during partial integration. A scenario none of whose checks apply in the current mode (for example only `judge`
checks offline) is skipped as well, never passed unscored.

What the wiring must do: pass `env.model` to every package that calls a model; let all packages publish on one bus
(`env.bus` or their own, returned as `bus`); the harness registers the scenario's fixture data tools in `tools`
(`ToolGate.register`), upserts fixture agents (`agt_<slug>`) in `agents`, and installs fixture skills with
`skills.install({ kind: "file", ref: "<evals/fixtures/skills/<id>>" })` (a folder containing `SKILL.md`).

### The trace the scorers read

Scorers only look at what the services return and publish. Implementations are expected to publish: `task.created` /
`task.updated` (incl. `step: "verify"` and `result`), `run.started` / `run.finished` (with `skillsLoaded`),
`run.tool.call` for every tool call (platform tools too), `run.skill.loaded` with `runId`, `decision.proposed` /
`decision.critiqued` / `decision.decided`, `change.recorded` (also for rejected proposals), `memory.written` and
`notification`. Only events after the setup steps count (seeded history is ignored).

## Writing scenarios

A scenario is data (`Scenario` zod schema in `src/types.ts`): `agents`, fixture `tools` (canned data so live models have
real numbers), fixture `skills`, `setup` and `act` steps (submit, chat, deliberate, proposeChange, memory*, skill*,
goal*), `checks` (scorers over the frozen observation), and an offline `script`. References: `$name.path` (value saved by
a step's `as`), `@now-10d`, `@agent:<slug>`. Builders: `contradictionScenario`, `doNothingScenario`, `triggerScenario`,
`triggerScenariosFromSkills` (trigger evals from each skill's own `metadata.teambot.triggers`), `agentTurns`.

Scripted model rules match contract-level features only: `role`, `agent`, `schemaKeys` (response-schema property names,
e.g. `strongestCounterArgument` for a Critique), `afterTool` (the last message carries that tool's result), `fresh`,
`hasTool`, `lastUser`, `text`. Platform tools are named by alias (`@delegate`, `@finish`, `@council`, `@change`,
`@skillLoad`, `@notify`, …, see `TOOL_ALIASES`) and resolved against the tools the engine actually offers. Embeddings are
deterministic concept vectors (`CONCEPTS` lexicon: "zoekvolume" and "search volume" share a dimension), so cross-language
retrieval and skill routing are testable offline. Requests no rule answers are listed per scenario under `unmatched`:
at integration that shows exactly which script needs adapting to a real implementation.

## Self-test

`pnpm vitest run evals` runs the whole suite offline against `test/support/reference-services.ts`: small, honest
implementations of the contracts (ledger with cooldowns, council, memory with supersede/forget, skills with router and
load trace, an orchestrator with a mini agent loop and evidence verification). The tests prove both directions: the suite
passes on correct behaviour, and the scorers catch broken behaviour (a ledger ignoring cooldowns, an engine not loading
required skills, no evidence verification, memory returning superseded or keeping forgotten content, a yes-man model, a
busy model that rewrites anyway). These fakes are test support only and are not exported.

## Reuse

No code copied. Design taken from OpenMausBot `evals/` (Apache-2.0): scorers run on a frozen snapshot and never touch
services, a deterministic scripted provider, committed live thresholds with a drift check, trigger sets with near-misses.
See `THIRD_PARTY_NOTICES.md`. Hermes' learning-loop anti-pattern ("at least one update") is tested against: capture of
small talk must store nothing.

## Nog niet gedaan

- Not yet run against the real packages (they are built in parallel). Expect `unmatched` script entries at integration
  where an implementation's tool ids, tool input shapes or capture schema differ from what the scripts assume; adapt the
  scripts or settle the contract proposals below.
- Live mode is implemented and tested with a stand-in gateway only; no real-model baseline exists yet, and the live
  thresholds in `thresholds.json` are first guesses to tune after the first real run.
- "Page rewritten 10 days ago" is seeded through the ledger *now* (in cooldown either way) because services have no
  injectable clock.
- No orchestrator-level case where a required skill cannot be loaded (only the `assertRequiredLoaded` check and
  load-before-work in the trace).
- Not covered yet: decision-council-only scenarios (critic on another provider as a hard check is non-critical),
  `ChangeLedger.evaluate` keep/revert lessons, `MemoryService.dream`, skill `feedback`/`proposeVersion`, knowledge
  `reflect` allowed to produce nothing, budgets/approvals, routines through the real scheduler.
- LongMemEval-style long-history memory benchmark (plan §3.4): only short real-world scenarios so far.
- No dashboard API for reports (see contract proposals); no markdown report.
- Live runs are sequential by default; no per-run cost cap besides the gateway's own budget.

## Contract proposals

- `// CONTRACT-PROPOSAL` platform tool ids: fix the ids of the engine's built-in tools (delegate, finish task, council,
  change proposal, skill load/feedback, memory search, notify) in `contracts/tools.ts`; until then `TOOL_ALIASES` guesses.
- Injectable clock (`now: () => Date`) for ledger, memory and orchestrator, so evals can backdate history exactly.
- A `CapturedFact` schema in `contracts/memory.ts` for the model output of `captureFromTurn` (`title`, `kind`, `content`,
  `confidence`, `supersedes`), so scripted capture works with any memory implementation.
- `SkillService.install({ kind: "file" })`: specify that `ref` is a skill folder (or `SKILL.md` path).
- State explicitly that `SkillService.load` publishes `run.skill.loaded` with `runId`, and that the orchestrator publishes
  `task.updated` with `step: "verify"` when it checks subtask evidence.
- `MemorySearch.agentId` means "search as this agent" (private items of other agents are hidden).
- `EvalReport`/`MetricResult` schemas (now in `src/types.ts`) into `contracts/api.ts` plus `GET /api/evals/latest`, so
  the dashboard can show the contradiction rate and the unnecessary-change rate (plan §3.2).
