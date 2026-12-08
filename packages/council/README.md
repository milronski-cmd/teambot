# @teambot/council

Implements two contracts from `@teambot/contracts` (`services.ts`):

- **`DecisionCouncil`**: decisions that touch money, reputation, strategy or anything public go through an evidence
  gate, a critic model from a different provider, and a decision that may contradict the user.
- **`ChangeLedger`**: "slim, niet druk". Every change to the outside world needs evidence, respects a cooldown, is
  checked for necessity, gets measured, and is kept or reverted, with the lesson stored.

No code was copied from other projects. The design follows PLAN §0.1, §3.2 and §8.2. It also keeps clear of two
known weaknesses from the research notes: learning loops that must always produce something (the necessity check and
the critic may answer "not needed"), and rollback that only works by hand (here a revert creates a rollback task).

## Usage

```ts
import { createDecisionCouncil, createChangeLedger } from "@teambot/council";

const council = createDecisionCouncil({ db, events, models, agents: registry, approvals });
const ledger = createChangeLedger({
  db, events,
  createTask: (a, from) => orchestrator.submit(a, from),
  scheduler, memory, models, agents: registry,
});
```

Both factories share the `council` migration namespace in the same `Db`.

### `createDecisionCouncil(deps)`

| dep | required | what for |
|---|---|---|
| `db: Db` | yes | table `council_decisions` (proposal + critique + decision + warnings per row) |
| `events: EventBus` | yes | publishes `decision.proposed`, `decision.critiqued`, `decision.decided`, `system` (warnings); listens to `approval.resolved` |
| `models: Pick<ModelGateway, "generate" \| "resolve">` | yes | critic call; `resolve("critic")` is a candidate |
| `agents: Pick<AgentRegistry, "get">` | yes | proposer's `model.primary`, `criticModel`, `autonomy`, `language` |
| `approvals?: Pick<ApprovalService, "request">` | no | decisions that need the user become a `decision` approval |
| `criticModels?: ModelRef[]` | no | extra critic candidates, tried after `agent.criticModel` and before role `critic` |
| `decideAloneFrom?` | no | per decision kind, the lowest autonomy at which the council may decide without the user (default: other 2, strategy/money/reputation/public 3, irreversible never) |
| `promptsDir?`, `now?` | no | prompt folder (default `<repo>/prompts/council`), clock for tests |

How `deliberate` works:
1. **Evidence gate (in code).** Without evidence from a data source (`source.kind` other than `agent`, in the
   proposal or its options), the result is critique verdict `needs-data` and decision status `rejected`. No model
   is called.
2. **Critic on a different provider (in code).** The candidates, in order, are `agent.criticModel`, then
   `criticModels`, then role `critic`. The first one whose vendor family (`providerFamily`, so
   `openrouter:anthropic/…` = `cli:claude-code` = `anthropic:…`) differs from the proposer's runs. When it fails, the
   next independent one runs. A same-provider critic runs only when no independent one works, and that adds a visible
   warning. The model the gateway actually used is checked too: when the gateway swapped in a model from the
   proposer's provider, the next independent candidate runs first. Warnings go into `decision.final`,
   `critique.notes`, `CouncilDecision.warnings` and a `system` event, and they force user approval.
3. **Structured critique** from `prompts/council/critic.*.md`: strongest counter-argument, flawed premises, missing
   data, necessity ("is doing nothing better?") and verdict. The output is validated with zod. If the critic
   cannot run, the decision is marked as not reviewed and needs the user.
4. **Decision (deterministic, no model).** `final` holds the advice, the evidence with numbers and the other
   options. `contradictsUser` is true when `userIdea` is not the recommended option (or doing nothing is best).
   `dissent` is set when the critic disagrees or finds the action unnecessary. `needsUserApproval` comes from kind
   × autonomy, and also when there is dissent, a contradiction of the user, or a warning. A "do nothing" decision
   needs approval only when there is dissent or it contradicts the user. Decisions without approval are `approved`
   by the council.

Extra methods besides the contract: `entries()` (shape of `GET /decisions`), `get`, `resolve`, `markExecuted`,
`close`.

### `createChangeLedger(deps)`

| dep | required | what for |
|---|---|---|
| `db: Db` | yes | table `change_records` |
| `events: EventBus` | yes | `change.recorded` on every state change; `system` for records the contract schema cannot carry (rejected without evidence) and for warnings |
| `createTask: Orchestrator["submit"]` | yes | rollback task on revert; measurement task when there is no `measure` |
| `scheduler?: Pick<Scheduler, "enqueue" \| "registerHandler">` | no | `markApplied` enqueues job `change.measure` (queue `council`) at `measureAt`; the ledger registers its handler |
| `memory?: Pick<MemoryService, "write">` | no | lesson as a memory item of kind `lesson` (team scope when the agent has a team) |
| `models?: Pick<ModelGateway, "generate" \| "resolve">` | no | necessity check by a critic from another provider (`prompts/council/change-necessity.*.md`), with the resource's history |
| `agents?: Pick<AgentRegistry, "get">` | no | proposer model, criticModel, team, language |
| `measure?: (record) => Promise<number \| undefined>` | no | reads the metric at `measureAt` |
| `necessityCheck?` | no | replaces the model-based necessity check |
| `criticModels?`, `cooldownDays?`, `minRelativeEffect?` (0.05), `metricDirection?`, `promptsDir?`, `now?` | no | tuning and tests |

- `propose` runs the cheap checks first. It rejects (status `rejected`, `rejectionReason`, stored and counted) when
  there is no evidence (or only the agent's own claims), when the proposal is incomplete, during the cooldown
  (`DEFAULT_COOLDOWN_DAYS` per kind, the same kind on the same resource, unless an evidence item from a data source,
  not the agent's own claim, is dated after the last change and not in the future), and when the necessity check says `not-needed`. If the necessity check itself fails, the change is
  admitted with a `system` warning.
- `markApplied` sets `appliedAt`, `measureAt`, `cooldownUntil` and the baseline, and schedules the measurement. The
  status is `measuring`, or `applied` without a scheduler.
- `evaluate` judges `improved` / `no-effect` / `worse` / `inconclusive`. It uses the relative change against the
  baseline, and a direction guessed from the metric name (position, cost, bounce, errors: lower is better).
  `improved` and `inconclusive` mean kept. `no-effect` and `worse` mean reverted, which creates a high-priority
  `change-rollback` task with the `rollbackPlan`. The lesson is stored on the record and in memory. The call is
  idempotent.
- `stats({ agentId?, since? })` is the anti-busy metric: applied vs rejected-as-unnecessary vs cooldown churn vs
  reverted. `busyRate` = (not needed + cooldown + reverted without effect) / proposals.

## Tests

`pnpm vitest run packages/council`: 39 tests. They use scripted fake models, an in-memory `Db` with the real
`EventLog` (so every event is checked against the contract schema), and no network. They cover the domain-name case
(the user wants warmtepompenradar.nl at 0 searches/month, the data shows warmtepompkopen.nl at 2,400/month, so the
decision contradicts the user and lists the other options), "doing nothing is best" in both the council and the
ledger, the evidence gate, critic independence and fallback, approvals (including a standing grant that resolves at once), cooldown with new data, keep/revert with
lessons, and the measurement job.

## Nog niet gedaan

- No live check against a real (local) model; the prompts are only tested with fake models. There is no eval
  scenario in `evals/` yet (contradiction rate, doing-nothing rate).
- `contradictsUser` and the recommended option are matched on text (option titles in `recommendation` /
  `userIdea`). An explicit field would be more reliable (see contract proposals).
- The metric direction is guessed from the metric name, unless `metricDirection` is injected.
- Without `measure`, the measurement job only creates a task. Something (an engine tool or the orchestrator) must
  then call `evaluate` with the value. There are no agent tools yet (`change_propose`, `council_deliberate`,
  `change_evaluate`); ToolGate/engine wiring is up to integration.
- A "reverted" status means the rollback task was created, not that it has finished.
- The cooldown is checked in `propose` against applied changes only. Two proposals for the same resource and kind
  that are both accepted before either is applied can both be applied; the gate (or `markApplied`) must catch that.
- The decision council does not yet look up lessons from memory, or earlier decisions on the same question.
- Not linked to the ledger: a change of kind `pricing` / `site-structure` does not trigger a council decision by
  itself.
- User-facing text is in `src/i18n.ts` (nl/en), not yet in a shared i18n system.
