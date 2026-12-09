# @teambot/council

Implements two contracts from `@teambot/contracts` (`services.ts`) and owns three platform tools (`PLATFORM_TOOLS`):

- **`DecisionCouncil`**: decisions that touch money, reputation, strategy or anything public go through an evidence
  gate, a critic model from a different provider, and a decision that may contradict the user.
- **`ChangeLedger`**: "slim, niet druk". Every change to the outside world needs evidence, respects a cooldown, is
  checked for necessity, gets measured, and is kept or reverted, with the lesson stored.
- **Tools** `change_propose`, `change_evaluate`, `council_deliberate` (owner council, action `internal`, base).

No code was copied from other projects. The design follows PLAN §0.1, §3.2 and §8.2. It also keeps clear of two
known weaknesses from the research notes: learning loops that must always produce something (the necessity check and
the critic may answer "not needed"), and rollback that only works by hand (here a revert creates a rollback task).

## Usage (composition root)

```ts
import { createDecisionCouncil, createChangeLedger, createCouncilTools } from "@teambot/council";

const council = createDecisionCouncil({ db, events, models, agents: registry, approvals, memory, now });
const ledger = createChangeLedger({
  db, events, now,
  createTask: (a, from) => fwd.orchestrator.submit(a, from),
  scheduler, memory, models, agents: registry,
  measure: (record) => latestKpiReadingAfter(record.metric, record.measureAt), // WIRING.md glue A
  decisions: council,
});
for (const t of createCouncilTools({ council, ledger, promptsDir, now })) gate.register(t.descriptor, t.handler, t); // t.describeCall titles the approval card
```

Both factories share the `council` migration namespace in the same `Db` (migration 2 adds lookup columns and
indexes). The council has no dependency on the ledger, so build it first and pass it to the ledger as `decisions`.

### `createDecisionCouncil(deps)` -> `DecisionCouncilService`

| dep | required | what for |
|---|---|---|
| `db`, `events` | yes | table `council_decisions`; publishes `decision.proposed`, `decision.critiqued`, `decision.decided`; listens to `approval.resolved` |
| `models: Pick<ModelGateway, "generate" \| "resolve">` | yes | critic call; resolves `role:` refs and role `critic` |
| `agents: Pick<AgentRegistry, "get">` | yes | proposer's models (primary + fallbacks), `criticModel`, `autonomy`, `language` |
| `approvals: Pick<ApprovalService, "request">` | yes | decisions that need the person become an Approval of kind `decision`, payload `{ decisionId }` |
| `memory?: Pick<MemoryService, "search">` | no | lessons relevant to the question are shown to the critic |
| `criticModels?`, `decideAloneFrom?`, `promptsDir?`, `now?` | no | extra critic candidates, autonomy thresholds per kind, prompt folder, clock |

`deliberate(input)` returns a `DecisionRecord { decision, proposal, critique }`:
1. **Validation (in code).** ServiceError 400 when `recommendedOptionIndex` is out of range, missing while doing
   nothing is not best, or set while doing nothing is best, and when `userIdea` is set but no option is marked
   `isUserIdea` (the user's idea must be evaluated like every other option).
2. **Evidence gate.** Without evidence from a data source (`source.kind` other than `agent`), the critique is
   `needs-data` and the decision status `needs-data`. No model is called.
3. **Critic on a different provider.** Candidates: `agent.criticModel`, `criticModels`, role `critic` (`role:` refs
   resolved). Preferred: a vendor family (`providerFamily`) different from the proposer's primary *and* fallbacks,
   then one different from the primary, and a same-provider critic only when no independent one works (a visible
   warning). The model the gateway actually used is checked too. The critic sees earlier decisions on the same
   question (or of the same kind by the same agent) and stored lessons.
4. **Decision (deterministic, no model).** `contradictsUser` = there is a user idea and the option at
   `recommendedOptionIndex` is not marked `isUserIdea` (or doing nothing is best). `dissent` when the critic disagrees
   or finds acting unnecessary. `warnings` (same provider, critic failed, proposer unknown) are on the Decision.
   `needsUserApproval` from kind x autonomy, and always on dissent, contradiction or a warning; "do nothing" needs
   approval only on dissent or contradiction. Decisions without approval are `approved` by the council.
5. **Approval.** The decision gets `approvalId`; `approval.resolved` decides it (approved -> `approved`,
   denied/expired -> `rejected`; expiry and policy count as the council, not the person) and publishes
   `decision.decided`. A standing grant that resolves at once is handled too.

Extra methods: `get(id)`, `markExecuted(id)` (idempotent; the ledger calls it), `close()`. `list()`/`records()`
are newest first with a limit (default 100, max 1000).

### `createChangeLedger(deps)` -> `ChangeLedgerService`

| dep | required | what for |
|---|---|---|
| `db`, `events` | yes | table `change_records`; publishes `change.recorded` (every create and status change, rejected included) and `change.measured`; `system` warnings |
| `createTask: Orchestrator["submit"]` | yes | rollback task on revert; `change-measure` task when there is no reading |
| `models` or `necessityCheck` | one of them | necessity check by a critic from another provider (`prompts/council/change-necessity.*.md`) or an injected check |
| `scheduler?` | no | `markApplied` enqueues `JOB_KIND.changeMeasure` (queue `council`, payload `{ changeId }`) at `measureAt`; the ledger registers the handler. Without it nothing measures (status stays `applied`). |
| `measure?: (record) => Promise<number \| undefined>` | no | reads the metric after `measureAt` (composition root: newest KpiReading) |
| `memory?`, `agents?` | no | lesson as memory item of kind `lesson` (team scope when the agent has a team, actor `system:council`); agent models, team, language |
| `decisions?: Pick<DecisionCouncilService, "get" \| "markExecuted">` | no | council link (below) |
| `decisionRequiredFor?`, `criticModels?`, `cooldownDays?`, `minRelativeEffect?` (0.05), `promptsDir?`, `now?` | no | tuning and tests |

- `propose(agentId, p, taskId?)` keeps only ChangeProposal fields from the input. It throws ServiceError 400 when the
  input cannot even be stored as a ChangeRecord (no resource, bad kind, `measureAfterDays` not positive). Otherwise it
  stores and announces a rejection with `rejectionCode`: `missing-evidence` (none, or only the agent's own claims),
  `invalid` (incomplete; or, with `decisions` wired, a pricing/site-structure change without an approved
  `decisionId`, or a `decisionId` that is unknown or not approved), `cooldown` (same kind on the same resource,
  unless an item of kind `tool` is dated after the last change and not in the future) and `not-needed` (necessity
  check; a same-provider critic adds a warning). A failing necessity check admits the change with a warning.
- `authorize(id, { agentId, taskId })` (the gate's pre-check): only the proposing agent; `proposed` any time;
  `applied`/`measuring` only within the same task; refused when another change of the same resource and kind was
  applied after this record was created (logical sequence, not clock time).
- `markApplied(id, baseline?)` (the gate only): idempotent; baseline = argument, else the proposal's; sets
  `appliedAt`, `measureAt`, `cooldownUntil`, schedules the job and marks the council decision executed.
- `evaluate(id, result, { baseline, evidence })`: `improved` / `no-effect` / `worse` / `inconclusive` from the
  relative change against the baseline and `metricDirection` (from the proposal; the metric name is only the
  fallback). Stores `result`, `verdict`, `measuredAt`, the evidence and the lesson; revert creates a high-priority
  `change-rollback` task (`rollbackTaskId`). Idempotent; concurrent calls share one evaluation.
- The `change.measure` job evaluates with the measure hook's value, or (no value, or the hook failed) creates one
  `change-measure` task for the owning agent, who reports with `change_evaluate`.
- `stats({ agentId?, since? })` -> contract `ChangeLedgerStats` from one indexed aggregate query. `busyRate` =
  (rejected not-needed + cooldown + verdict no-effect) / proposals. `list()` newest first with a limit.
- `measureTask(id)`: the change-measure task of a change.

### Tools (`createCouncilTools({ council, ledger, promptsDir?, now? })`)

Descriptions and field docs come from `prompts/council/tools.md`. Agent and task always come from the ToolContext.
Evidence follows the Provenance rule: an item whose `source.ref` is a successful gated call of the run or task
(`ctx.lookupCall`) becomes `kind: "tool"` dated by that call; a `tool` item without one is downgraded to `agent`
(listed back as `unverifiedEvidence`); other items are dated now. Agents never set evidence times, so only data a
tool fetched after the last change can lift a cooldown.

- `change_propose`: the proposal fields; returns `changeId`, `status`, `changeProposalId` when accepted, or the
  rejection code and reason.
- `change_evaluate { changeId, value?, evidence }`: only the owning agent, only in that change's `change-measure`
  task; a value needs data evidence; without a value the verdict is `inconclusive`.
- `council_deliberate`: the proposal fields; returns status, advice, approvalId, warnings and the critique summary.

## Tests

`pnpm vitest run packages/council`: 84 tests (plus 2 live ones that skip without a local model), scripted fake models, an in-memory `Db` with the real `EventLog` (every
event is checked against the contract schema), no network. They cover the domain-name case (warmtepompenradar.nl at
0 searches/month vs warmtepompkopen.nl at 2,400/month: the decision contradicts the user and lists the other
options), "doing nothing is best" in the council and the ledger, the evidence gate, critic independence (role refs,
fallback models, gateway substitution, open-model hosts), earlier decisions and lessons for the critic, approvals
(approve, deny, expire, foreign approval, standing grant), validation, authorize and the cooldown race, evidence
stamping through the tools, keep/revert with lessons, the measurement job, the council link and the v1 -> v2 migration.

`test/live.test.ts` runs the council prompts on a local OpenAI-compatible model when one answers on
`LIVE_MODEL_URL` (default `http://127.0.0.1:18434/v1`, key in `LIVE_MODEL_API_KEY`), loopback only; otherwise it is
skipped.

## Nog niet gedaan

- Live check: the live test exists but has not run against a real model yet (the local server on this PC needs an
  API key that is not available to the tests). It was verified against a mock OpenAI-compatible server only.
- Eval scenarios for contradiction rate and doing-nothing rate belong to `evals/` (evals package).
- Wiring in apps/server: register `createCouncilTools(...)` in the gate, pass `memory` to the council and
  `decisions: council` to the ledger (build the council first), and wire `measure` (WIRING.md glue A). Without
  `decisions` the ledger does not require council decisions for pricing/site-structure changes.
- Notification when a decision approval expires is the Notifier's job (it owns approval alerts); the council only
  publishes `decision.decided` with status `rejected`.
- `reverted` means the rollback task was created (contract); the task shows whether it ran.
- User-facing text is in `src/i18n.ts` (nl/en); there is no shared i18n system in contracts.
