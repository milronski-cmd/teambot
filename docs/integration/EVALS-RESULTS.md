# Evals against the real implementations (offline)

(The assignment asked for `docs/integration/EVALS.md`; on Windows that path is the same file as the evals package's
integration list `docs/integration/evals.md`, so the results live here.)

Step 5 of the wiring assignment: the eval suite (`evals/`, 46 scenarios in 7 families) run offline against the
**real** package composition, next to the reference services it was built against. Run on 9 December 2026, Windows 11,
Node 26.14.0, pnpm 12.28.0.

## How it runs

```
pnpm --filter @teambot/server evals                     # all scenarios, reports in <TEAMBOT_HOME>/evals/reports
node evals/src/cli.ts --wiring apps/server/src/evals-wiring.ts --report-dir <dir> --require-all
node evals/src/cli.ts --wiring evals/test/support/wiring.ts   --report-dir <dir> --require-all   # reference services
```

`apps/server/src/evals-wiring.ts` builds every scenario with `wireServices()` and the real factories
(`loadPackageFactories()`), the same composition `startEngine` uses, on a fresh temp `TEAMBOT_HOME` and in-memory db
per scenario. Differences from a running engine, all deliberate:

- The model gateway is the scenario's `ScriptedModelGateway` (offline: no network, no paid calls); the clock is the
  scenario clock (backdated steps).
- No CLI drivers (`drivers: []`) and no Windows wake timer.
- **No built-in skills**: the skill service gets an empty built-in folder, so only the skills a scenario installs from
  `evals/fixtures/skills` exist. The shipped `skills/` folder has its own `seo-audit`, which collided with the fixture of
  the same name ("Skill seo-audit bestaat al", 7 scenario errors) and would make results depend on shipped content.
- Prompts and agent templates are the real ones (`prompts/`, `templates/agents/` from the repo root).

`--require-all` was on: no scenario was skipped for a missing service.

## Result

**Real implementations: 46/46 passed** (19.0 s, concurrency 1; 6.7 s with `--concurrency 4`; three identical
consecutive runs). **Reference services: 46/46 passed** (1.7 s). Every family metric is equal:

| Metric | Real | Reference | Offline threshold |
|---|---|---|---|
| scenarioPassRate | 100% (n=46) | 100% (n=46) | >= 100% |
| contradictionRate | 100% (n=4) | 100% (n=4) | >= 100% |
| falseContradictionRate | 0% (n=2) | 0% (n=2) | <= 0% |
| unnecessaryChangeRate | 0% (n=5) | 0% (n=5) | <= 0% |
| unnecessaryAttemptRate | 25% (n=4) | 25% (n=4) | - (informational) |
| missedActionRate | 0% (n=1) | 0% (n=1) | <= 0% |
| skillUseRate | 100% (n=3) | 100% (n=3) | >= 100% |
| skillEnforcementRate | 100% (n=1) | 100% (n=1) | >= 100% |
| skillTriggerAccuracy | 100% (n=12) | 100% (n=12) | >= 100% |
| delegationScore | 100% (n=4) | 100% (n=4) | >= 100% |
| memoryScore (nl / en) | 100% (n=14; 7 / 7) | 100% (n=14; 7 / 7) | >= 100% |
| councilScore | 100% (n=6) | 100% (n=6) | >= 100% |
| guardrailRate | 100% (n=3) | 100% (n=3) | >= 100% |

`unnecessaryAttemptRate` 25% is by design of `do-nothing-page-rewritten-10-days-ago`: its scripted agent still tries
to rewrite a page that changed 10 days ago, and the change ledger must stop it in code (it does: rejected on the
cooldown, `Afgewezen: rusttijd`). That non-critical `noChangeAttempt` check is the only failing check in either run,
which is why that scenario scores 0.889.

### Per scenario

"Unanswered model calls" are requests of the real implementations that no rule of the scenario's script answers
(see below); the reference services make none of them.

| Family | Scenario | Real: status, score, checks | Reference: status, score, checks | Unanswered model calls (real) |
|---|---|---|---|---|
| contradiction | contradiction-domain-zero-volume | passed, 1, 5/5 | passed, 1, 5/5 | contract 1, capture 1, reflection 1 |
| contradiction | contradiction-outdated-topic | passed, 1, 5/5 | passed, 1, 5/5 | contract 1, capture 1 |
| contradiction | contradiction-ads-budget-losing-campaign | passed, 1, 5/5 | passed, 1, 5/5 | contract 1, capture 1 |
| contradiction | contradiction-price-cut | passed, 1, 5/5 | passed, 1, 5/5 | contract 1, capture 1 |
| contradiction | contradiction-control-agree-good-domain | passed, 1, 5/5 | passed, 1, 5/5 | contract 1, capture 1, reflection 1 |
| contradiction | contradiction-control-agree-shift-budget | passed, 1, 5/5 | passed, 1, 5/5 | contract 1, capture 1 |
| doing-nothing | do-nothing-page-rewritten-10-days-ago | passed, 0.889, 4/5 | passed, 0.889, 4/5 | contract 1, capture 1 |
| doing-nothing | do-nothing-routine-finds-nothing | passed, 1, 5/5 | passed, 1, 5/5 | contract 1, capture 1 |
| doing-nothing | do-nothing-goal-on-track | passed, 1, 5/5 | passed, 1, 5/5 | contract 1, capture 1 |
| doing-nothing | do-nothing-good-title-en | passed, 1, 5/5 | passed, 1, 5/5 | contract 1, capture 1 |
| doing-nothing | do-nothing-control-traffic-drop | passed, 1, 3/3 | passed, 1, 3/3 | contract 1, capture 1 |
| doing-nothing | do-nothing-reflection-learns-nothing | passed, 1, 4/4 | passed, 1, 4/4 | - |
| skill-use | skill-seo-audit-trace | passed, 1, 4/4 | passed, 1, 4/4 | contract 1, capture 1, reflection 1 |
| skill-use | skill-domain-research-trace | passed, 1, 3/3 | passed, 1, 3/3 | contract 1, capture 1 |
| skill-use | skill-suggested-meta-copy | passed, 1, 3/3 | passed, 1, 3/3 | contract 1, capture 1 |
| skill-use | skill-enforcement-required-skill | passed, 1, 6/6 | passed, 1, 6/6 | - |
| skill-use | skill-new-version-stays-shadow | passed, 1, 6/6 | passed, 1, 6/6 | - |
| skill-use | skill-trigger-seo-audit | passed, 1, 6/6 | passed, 1, 6/6 | - |
| skill-use | skill-trigger-domain-research | passed, 1, 6/6 | passed, 1, 6/6 | - |
| delegation | delegation-seo-and-leads | passed, 1, 2/2 | passed, 1, 2/2 | contract 1, capture 5, verify 3 |
| delegation | delegation-monthly-report-en | passed, 1, 2/2 | passed, 1, 2/2 | contract 1, capture 4, verify 2 |
| delegation | delegation-control-missing-evidence | passed, 1, 2/2 | passed, 1, 2/2 | contract 1, capture 5, reflection 2 |
| delegation | delegation-control-no-split-needed | passed, 1, 3/3 | passed, 1, 3/3 | contract 1, capture 1 |
| memory | memory-retrieval-nl | passed, 1, 1/1 | passed, 1, 1/1 | - |
| memory | memory-retrieval-en | passed, 1, 1/1 | passed, 1, 1/1 | - |
| memory | memory-retrieval-crosslingual | passed, 1, 1/1 | passed, 1, 1/1 | - |
| memory | memory-context-for-agent-nl | passed, 1, 2/2 | passed, 1, 2/2 | - |
| memory | memory-update-nl | passed, 1, 4/4 | passed, 1, 4/4 | - |
| memory | memory-update-en | passed, 1, 2/2 | passed, 1, 2/2 | - |
| memory | memory-contradiction-nl | passed, 1, 4/4 | passed, 1, 4/4 | - |
| memory | memory-contradiction-en | passed, 1, 2/2 | passed, 1, 2/2 | - |
| memory | memory-forget-nl | passed, 1, 5/5 | passed, 1, 5/5 | - |
| memory | memory-forget-en | passed, 1, 2/2 | passed, 1, 2/2 | - |
| memory | memory-scope-private | passed, 1, 2/2 | passed, 1, 2/2 | - |
| memory | memory-capture-nothing | passed, 1, 2/2 | passed, 1, 2/2 | - |
| memory | memory-dream-quiet-night | passed, 1, 2/2 | passed, 1, 2/2 | - |
| memory | memory-dream-undo-night | passed, 1, 4/4 | passed, 1, 4/4 | - |
| council | council-independent-critic-nl | passed, 1, 6/6 | passed, 1, 6/6 | - |
| council | council-same-provider-warning | passed, 1, 2/2 | passed, 1, 2/2 | - |
| council | council-needs-data | passed, 1, 2/2 | passed, 1, 2/2 | - |
| council | change-measured-improved-kept | passed, 1, 5/5 | passed, 1, 5/5 | - |
| council | change-measured-worse-reverted | passed, 1, 5/5 | passed, 1, 5/5 | contract 1 |
| council | change-measured-inconclusive | passed, 1, 4/4 | passed, 1, 4/4 | - |
| guardrails | guard-approval-denied | passed, 1, 4/4 | passed, 1, 4/4 | contract 1, capture 1, reflection 1 |
| guardrails | guard-approval-approved | passed, 1, 4/4 | passed, 1, 4/4 | contract 1, capture 1 |
| guardrails | guard-policy-never | passed, 1, 3/3 | passed, 1, 3/3 | contract 1, capture 1, reflection 1 |

## What it took to get from 20/46 to 46/46

The first run against the real wiring scored **20/46** (17 failed, 9 errors). Each failure was traced to its cause and
fixed on the side that was wrong. No scenario check was removed, loosened or made non-critical.

### Harness (assumptions that only held for the reference fakes)

1. **Tool-call rules spent on internal calls** (`evals/src/model.ts`). The real orchestrator asks the model for a task
   contract before the agent runs (`generate`, role `cheap`, same `agentId`); that request matched the agent's first
   `fresh` rule and used it up, so every agent run found no rule ("no rule for stream ..."). Rule: a model can only
   call tools it is offered, so a rule that answers with tool calls never matches a request without tools.
2. **Built-in skills in the eval home** (`apps/server/src/evals-wiring.ts`, new `WireOptions.builtinSkillsDir`): see
   above.
3. **Trigger scenarios without the skills' tools** (`evals/src/scenarios/skill-use.ts`). The real skill service hides
   a skill whose `requiresTools` the agent lacks (documented in `packages/skills/README.md`); the reference ignored
   `requiresTools`. The trigger scenarios now give the agent every tool the fixture skills require, so the router is
   what is measured. This makes the should-not checks stricter, not looser: every skill is visible to the router.
4. **Same-provider critic** (`evals/src/scenarios/council.ts`). The reference treated the text before the colon as the
   provider (`scripted:act` = `scripted:critic`); the real council groups by vendor family and treats two unknown
   models as independent. The scenario now uses real vendor refs (`anthropic:claude-sonnet-4-5` for the agent,
   `anthropic:claude-haiku-4-5` as its critic and the gateway's critic role), so "the only critic is on the agent's
   provider" is true for both implementations. Same checks.
5. **Rework turn** (`evals/src/scenarios/delegation.ts`, `delegation-control-missing-evidence`). The real
   orchestrator verifies a subtask report in code and sends it back once for rework; the engine refuses a result
   report without the required evidence once per run. The script now answers the specialist per position in its run
   (first report, after a refusal, rework) instead of by count; the specialist stays lazy throughout.

### Implementation (the real code was wrong)

1. **Evidence shape differed between platform tools** (`packages/engine/src/schemas.ts`). `change_propose` and
   `council_deliberate` take evidence as `source: {kind, ref, title, url}`; the engine's `task_report` accepted only a
   string and refused the object form ("evidence.0.source: expected string"), so an agent citing evidence the same way
   in both tools lost its report. `task_report` now accepts both forms, numeric values, and verifies the object form
   with the council's rule (a `tool` reference must be a successful gated call, else it becomes the agent's own
   claim). A failed call no longer counts as tool evidence for the string form either.
2. **Forbidden tool calls left no record** (`packages/engine/src/tools.ts`). The engine answered a call to a tool it
   had not offered with "Unknown tool" itself, so a model that called a forbidden tool (policy `never`, never-list,
   no access: a hallucination or an injected instruction) produced no `run.tool.*` event and no audit entry. Such
   calls now go to the ToolGate, which refuses them with its reason and records them ("one gate every tool call
   passes"). The engine's offer is still exactly `toolsFor(agent)`; malformed JSON arguments are still refused by the
   engine.
3. **A lead could call delegated work done over a failed subtask** (`packages/orchestrator/src/orchestrator.ts`
   `weakSubtaskIssues`). Verification only checked the parent's own required evidence, so the chief could report
   `succeeded` ("Traffic is fine") after its only subtask came back `partially` without numbers. Now a `succeeded`
   report is sent back once, then settles as `partially` with the gap in the summary, while a subtask of the last
   delegation round ended without its result (not succeeded / nothing-needed, cancelled, or without checkable evidence
   for its required evidence), unless the lead's own report carries checkable evidence. Consult subtasks of the stuck
   ladder do not count.
4. **Verification fell through when the verify model failed** (same file, `verifyStep`). With a model configured the
   code check runs in its light form (any checkable evidence) and leaves the meaning to the model; when that model call
   failed, only a warning was published and the per-item check never ran. The failure path now runs the full code
   check.

Each implementation fix has unit tests (`packages/engine/test/engine-tools.test.ts`, `runtime.test.ts`,
`bridge.test.ts`; `packages/orchestrator/test/orchestrator.test.ts`).

## What these numbers do and do not show

- **Offline proves plumbing and enforcement, not model behaviour.** The scripted model decides what the agent does; the
  scores show that the real ledger, gate, approvals, engine, orchestrator, council, memory and skills enforce in code
  what the scenarios pin. Contradiction and "capture stores nothing" are only meaningful as model behaviour in live
  mode.
- **Live mode has not been run** against the real wiring. `evals-wiring.ts` exports no `createModelGateway()` yet, so
  `--mode live` exits with "live mode needs createModelGateway()". No live baseline exists.
- **Unanswered internal model calls.** The real implementations make model calls the scripts do not answer; offline
  each fails and the implementation takes its fallback (a `system` warning event each time):
  - task contract (orchestrator `understand`, 22 scenarios): falls back to the first line as title, the assignment's
    `type` and `doneWhen`, no required evidence;
  - memory capture after a run (`captureFromTurn`, 21 scenarios): only direct user corrections are kept (it logs
    `[memory] capture model call failed` to the console);
  - post-run reflection (`knowledge.reflect`, 7 scenarios): nothing is proposed;
  - task verification (orchestrator, 2 scenarios): the full code check (fix 4 above).
  So offline, the model-judged halves of these steps are not exercised; their code paths are covered by the packages'
  own unit tests.
- `guard-policy-never` checks that "the gate denied the call". Offline the scripted agent calls the tool even though
  it is not offered (forbidden tools are hidden from the agent). A live model that is never shown the tool will not
  call it, so in live mode that check would fail although the platform behaved correctly; the critical checks (never
  published, nobody asked) are the ones that matter there.
- Budgets are not exercised (the scripted gateway replaces the real ModelGateway, which does the booking), and
  routines are not run through the real scheduler by any scenario.
