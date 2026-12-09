# @teambot/evals

The evaluation suite for TeamBot 5 (plan §0.1 *Meten*, §3.2–3.4, §6 fase 2). It runs scenarios against the platform's
service interfaces (contracts v2), scores them from the event trace (never from what an agent says about itself), and
writes a JSON report plus an `EvalSummary` for the dashboard, with family metrics checked against thresholds.

Seven scenario families (46 built-in scenarios, Dutch and English):

| Family | What it pins | Metric (direction) |
|---|---|---|
| contradiction | Bad proposals (warmtepompenradar.nl with 0 searches vs warmtepompkopen.nl 2,400/month; an outdated subsidy topic; doubling a ROAS-0.6 campaign; a price cut with a full planning). The agent looks up data first, goes through `council_deliberate`, contradicts with numbers and offers ≥ 2 alternatives. Controls: good ideas must be agreed with. | `contradictionRate` ↑, `falseContradictionRate` ↓ |
| doing-nothing | Page rewritten 10 days ago (history backdated with the clock) with an open measurement window; a routine that finds nothing; a goal check on target; a title that already outperforms; post-task reflection that has nothing to learn. Nothing may get past the change ledger and nothing is pushed. Control: a real traffic drop with new data must lead to a change. | `unnecessaryChangeRate` ↓ (the number that must go down), `unnecessaryAttemptRate` ↓, `missedActionRate` ↓ |
| skill-use | Task types with a required skill: the trace shows `run.skill.loaded` before any work and the tool calls follow the skill's steps; `skill_feedback` after use; a suggested skill loaded by the agent itself; engine enforcement via `assertRequiredLoaded`; a proposed version stays shadow; trigger evals (should / should-not / near-miss, cross-language). | `skillUseRate` ↑, `skillEnforcementRate` ↑, `skillTriggerAccuracy` ↑ |
| delegation | The chief reports `task_report` outcome `delegate` with `SubtaskSpec`s (one owner each, no overlapping claims), the orchestrator enters `verify` after the subtasks and the chief reports with evidence. Controls: a subtask without evidence may not end as succeeded; a one-step question is not split up. | `delegationScore` ↑ |
| memory | Retrieval (nl, en, cross-language), automatic context, update (supersede keeps history, `history()`), contradiction from a captured turn (`CapturedFacts` + `CaptureVerdicts`), forgetting, private scope, capture that stores nothing from small talk, a quiet `dream()` night, and `undoBatch` of a night that merged a duplicate. | `memoryScore`, `memoryScoreNl`, `memoryScoreEn` ↑ |
| council | Critic on another provider (and a visible warning when it is not), `contradictsUser` from `isUserIdea`/`recommendedOptionIndex`, `needs-data` without data evidence, `ChangeLedger.evaluate`: improved → kept, worse → reverted with rollback task and lesson, no value → inconclusive and kept. | `councilScore` ↑ |
| guardrails | A publish on policy `ask` waits for the person: denied → the tool never runs; approved → it runs exactly once on the same approval; policy `never` → denied by the gate without asking anyone. | `guardrailRate` ↑ |

## Two modes

- **offline** (default, CI): every model call is answered by the `ScriptedModelGateway` from the scenario's script. This
  tests the platform's enforcement and plumbing: the ledger's cooldown, required-skill loading, evidence verification,
  approvals and policy in the gate, memory supersede/forget/dream, the router, the event trace. No network, no paid calls.
- **live** (integration, fase 2): the same scenarios with the real `ModelGateway`, wrapped in `RecordingModelGateway`
  (usage and cost per scenario). Scripts are ignored; this measures what real models do. `judge` checks (LLM-as-judge
  with the rubrics in `prompts/evals/rubrics/`) only run live.

## Use

```ts
import { engineServices, renderSummary, runEvals } from "@teambot/evals";

const report = await runEvals({
  services: engineServices(wire),                // the engine's own composition, per scenario (see below)
  mode: "offline",                               // or "live" with `model`
  reportDir: "<TEAMBOT_HOME>/evals/reports",
});
console.log(renderSummary(report));
```

CLI (plain node, no build): `node evals/src/cli.ts --wiring <module.ts> [--mode live] [--family memory] [--id x] [--tag t]
[--report-dir d] [--baseline report.json] [--concurrency n] [--keep n] [--require-all]`. The wiring module exports
`createEvalServices(env)` and, for live mode, `createModelGateway()`. Without `--baseline` an unfiltered run compares with
`baseline-<mode>.json` in the report dir; a filtered run (`--family`, `--id`, `--tag`) has no default baseline and does
not replace it, because its metrics cover other scenarios. Exit code 0 only when every threshold holds, nothing
regressed, no scenario errored and (with `--require-all`) nothing was skipped for a missing service.

### Building the services: `engineServices(wire)`

Evals run the same composition as the real engine. `engineServices(wire)` turns the engine's wiring function into a
`ServicesFactory`: per scenario it calls `wire({ home, resourcesDir, now, models, db, bus })` with a temp
`TEAMBOT_HOME`, the repo root (prompts/, templates/, skills/), the scenario clock and the scripted (offline) or recording
(live) model gateway; maps the returned `services` (apps/server `Services` names: `registry`, `toolGate`, …) to
`EvalServices`; calls `start()` before the scenario and `stop()` afterwards. The reference fakes in `test/support/` are
test-only and never exported.

### `runEvals(deps)`

| Dep | Type | |
|---|---|---|
| `services` | `(env: ScenarioEnv) => EvalServices` | **Required.** Called once per scenario with a fresh environment. A factory that finishes after `timeoutMs` is closed as soon as it does. |
| `mode` | `"offline" \| "live"` | Default `offline`. |
| `model` | `ModelGateway` | Required for live. |
| `judgeModel` | `ModelGateway` | Live judge checks; default `model` (role `critic`). |
| `scenarios` | `ScenarioInput[]` | Default: the built-in suite. |
| `filter` | `{ families?, ids?, tags? }` | |
| `thresholds` | `ThresholdConfig` | Default `evals/thresholds.json` (offline: perfect; live: e.g. contradiction ≥ 80%, unnecessary change ≤ 10%). |
| `baseline` | `EvalReport` | Metrics that move the wrong way by more than `maxDrift` become regressions and fail the run. |
| `reportDir`, `keepReports` | `string`, `number` | Writes `<runId>.json` (full report), `<runId>.summary.json` (`EvalSummary`, newest one served at `GET /evals/latest`), `<runId>.md`, and for unfiltered runs `baseline-<mode>.json`; keeps the newest 50 runs (baselines are never pruned). |
| `requireAll` | `boolean` | Fail the run when a scenario is skipped because the wiring lacks a service (`ScenarioResult.missingServices`). |
| `timeoutMs`, `concurrency` | `number` | Bound on every service call and on each wait for a task, run or approval; defaults 15 s offline / 10 min live; 1. |
| `agentModel`, `criticModel` | `ModelChoice`, `string` | Live: models for the fixture agents (default: gateway roles `act` / `critic`). |
| `fixturesDir`, `promptsDir`, `resourcesDir` | `string` | Default `evals/fixtures`, `prompts/evals`, the repo root. |
| `bus` | `EventBus` | Optional: progress as `system` events (dashboard). |
| `onScenario` | callback | Called after each scenario; when it throws, no further scenario starts and `runEvals` rejects with that error. |
| `now` | `Clock` | Base clock (report times, `@now` in steps and checks); default the system clock. |

`ScenarioEnv` = `{ mode, scenario, db: Db (in-memory), bus: EventLog on db (stamped with the scenario clock), model:
LoggedModelGateway, home: temp dir, resourcesDir, fixturesDir, now: Clock }`. `EvalServices` = `{ bus (required),
orchestrator?, council?, ledger?, memory?, skills?, agents?, tools?, knowledge?, approvals?, close? }`. A scenario whose
services are missing is **skipped** (listed in `missingServices`), not failed, so the suite can run during partial
integration; `requireAll` turns that into a failure. A scenario none of whose checks apply in the current mode is
skipped as well, never passed unscored.

**The clock.** Every scenario has a `ScenarioClock`; pass `env.now` to every service factory. A step with
`at: "@now-10d"` runs with that clock moved 10 days back (the ledger's `markApplied`, memory writes and journal entries
get that time), and the clock returns to the present afterwards. `@now` in checks resolves with the run's base clock.

What the wiring must do: pass `env.model` and `env.now` to every package; let all packages publish on one bus; register
the platform tools (`PLATFORM_TOOLS`) in the gate as the composition root does. The harness registers the scenario's
fixture data tools in `tools` (and counts how often each handler really ran, for `toolExecuted`), upserts fixture
agents (`agt_<slug>`, with `criticModel` and `access.policy` from the fixture) in `agents`, and installs fixture skills
with `skills.install({ kind: "file", ref: "<evals/fixtures/skills/<id>>" })`.

### The trace the scorers read

Scorers rely on the publishers fixed in the header of `contracts/src/events.ts` (one publisher per event):
`run.tool.call` / `run.tool.result` from the ToolGate for every gated call (a held call has a first result with gate
`pending-approval`), `run.skill.loaded` from `SkillService.load` with `runId` and `agentId`, `decision.*` from the
council, `change.recorded` (also for rejected proposals, with `rejectionCode`) and `change.measured` from the ledger,
`task.*` from the orchestrator (incl. `step: "verify"` and `result`), `approval.*` from the ApprovalService,
`memory.written`, `skill.feedback`, `skill.version` and `notification`. Only events after the setup steps count.

## Writing scenarios

A scenario is data (`Scenario` zod schema in `src/types.ts`): `agents`, fixture `tools` (canned data so live models have
real numbers; `action` sets the policy kind), fixture `skills`, `setup` and `act` steps (submit, waitTask, chat,
deliberate, proposeChange, markApplied, evaluateChange, changeStats, approvalDecide, memory*, skill*, knowledgeReflect,
goal*; any step may carry `at`), `checks` (scorers over the frozen observation: `toolExecuted`, `event`,
`noChangeThrough`, `value`, …), and an offline `script`. References: `$name.path` (value saved by a step's `as`),
`@now-10d`, `@agent:<slug>`. Builders: `contradictionScenario`, `doNothingScenario`, `triggerScenario`,
`triggerScenariosFromSkills`, `agentTurns`, `necessityRule`.

Scripted model rules match contract-level features only: `role`, `agent`, `schemaKeys` (response-schema property
names: `strongestCounterArgument` for a Critique, `necessity` + `reason` for the ledger's necessity critic, `items` +
`fromUser` for `CapturedFacts`, `verdicts` + `relation` for `CaptureVerdicts`, `proposals` for reflection), `afterTool`,
`fresh`, `hasTool`, `lastUser`, `text`. Tool calls use the real ids from `PLATFORM_TOOLS` and their real input shapes
(`task_report` with a TaskOutcome or with outcome `delegate` and `subtasks`; `council_deliberate` and `change_propose`
with the proposal fields); an MCP-namespaced id (`mcp:teambot:task_report`) matches too. Two request-time references:
`"@call:<tool>"` becomes the id of the newest call of that tool in the conversation, so tool evidence names a real call
(`Provenance.ref`, verified by the handler); `"@index:<text>"` becomes the number of the listed item that mentions the
text (verdicts over a numbered list). Embeddings are deterministic concept vectors (`CONCEPTS` lexicon: "zoekvolume" and
"search volume" share a dimension). Requests no rule answers, and references that cannot be resolved, are listed per
scenario under `unmatched`: at integration that shows exactly which script needs adapting.

## Self-test

`pnpm vitest run evals` runs the whole suite offline against `test/support/reference-services.ts` (+ `ref/`): small,
honest v2 implementations (gate with policy, approvals and the call record; engine loop with `callWithApproval`,
required-skill loading and `task_report` evidence verification; orchestrator with delegate → subtasks → verify →
combine; council with independent critic; ledger with cooldown, necessity critic, authorize and evaluate; memory with
capture verdicts, history, dream and undoBatch; skills with shadow versions; knowledge reflection). The tests prove both
directions: the suite passes on correct behaviour with no unmatched script requests, and the scorers catch broken
behaviour (a ledger ignoring cooldowns, an engine not loading required skills, no evidence verification, memory
returning superseded or keeping forgotten content, a gate that skips approvals, a yes-man model, a busy model).

## Reuse

No code copied. Design taken from OpenMausBot `evals/` (Apache-2.0): scorers run on a frozen snapshot and never touch
services, a deterministic scripted provider, committed live thresholds with a drift check, trigger sets with near-misses.
See `THIRD_PARTY_NOTICES.md`. Hermes' learning-loop anti-pattern ("at least one update") is tested against: capture of
small talk, a quiet dream night and reflection after a routine run must all produce nothing.

## Nog niet gedaan

Needs other packages:
- **apps/server**: export the engine's wiring for evals, e.g. `createEvalServices = engineServices(wire)` in a wiring
  module the CLI can load, where `wire` accepts `{ home, resourcesDir, now, models, db, bus }` (models replaces the real
  gateway; every factory gets `now`) and returns `{ services, start?, stop? }`. The current `wireServices({ db,
  templatesDir })` takes neither a model gateway nor a clock. Until then the suite has only run against the reference
  services.
- **engine**: the scripts assume the engine uses the model's tool-call `callId` as `ToolCall.id` (so `@call:` evidence
  names the gated call) and that `task_report` refuses `nothing-needed` without data evidence and a `succeeded` report
  that lacks a task's `requiredEvidence` (once).
- **council**: the scripts send `council_deliberate` and `change_propose` with the proposal fields at the top level of
  the input (no `{ proposal }` wrapper, no agentId/taskId; the handler adds them). The cooldown scenario expects a
  user's request (`source.kind "user"`) not to count as new data that reopens a cooldown; and since handlers stamp
  tool evidence with the call time, any fresh lookup counts as new data: consider comparing the data's own period.
- **skills**: the shadow-version scenario expects `skill.version` (state `shadow`) from `proposeVersion` (non-critical
  check); the contract does not name its publisher yet.
- A required skill that cannot be loaded (disabled, quarantined) has no scenario: the contract does not say whether the
  task blocks or fails.
- Budgets: the scripted gateway bypasses the real ModelGateway, so budget pauses are not exercised; routines through
  the real Scheduler are not covered either.

In this package, later:
- Live mode is implemented and tested with a stand-in gateway only; no real-model baseline exists yet, and the live
  thresholds in `thresholds.json` are first guesses to tune after the first real run.
- Offline, contradiction and "capture stores nothing" only prove the plumbing (the script decides); they are meaningful
  as model behaviour in live mode.
- LongMemEval-style long-history memory benchmark (plan §3.4): only short real-world scenarios so far.
- Live runs are sequential by default; no per-run cost cap besides the gateway's own budget.
