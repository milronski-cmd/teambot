# Wiring report: the real engine, end to end (branch v5)

Status of the composition root (`apps/server/src/wire.ts`, see `WIRING.md`) after integration: what is wired and
proven by a test, what was checked by hand on a real server, what is not tested, and the known issues. Written for an
independent verifier; every claim below names its test or command.

## Numbers (9 Dec 2026, Windows 11, Node 26.14, pnpm 12)

| Check | Command | Result |
|---|---|---|
| Typecheck | `pnpm -r typecheck` | clean, all packages |
| Tests | `pnpm vitest run` | 143 files passed, 3 skipped; 1948 tests passed, 9 skipped (the skips are opt-in live tests) |
| Evals, offline, real wiring | `pnpm --filter @teambot/server evals --require-all` | 46/46, every metric equal to the reference run; details in `EVALS-RESULTS.md` |
| Evals, offline, reference fakes | `node evals/src/cli.ts --wiring evals/test/support/wiring.ts --report-dir <dir> --require-all` | 46/46 |
| Real server on 4848 | see "Real server run" | health, 33 GET routes, POST routes, SSE, dashboard, API shutdown: all as expected after two fixes |

Two notes on commands: pnpm 12 forwards a literal `--` to the script, so pass eval flags without it
(`pnpm --filter @teambot/server evals --family council`, not `... evals -- --family council`). The eval results file
is `EVALS-RESULTS.md` because `evals.md` (the evals package's integration notes) already exists and Windows file names
are case-insensitive.

## Wired and proven by a test against the real packages

All e2e tests boot the real engine in-process (`apps/server/test/e2e/harness.ts`) with a temp `TEAMBOT_HOME`, a
loopback OpenAI-compatible scripted model and every non-loopback fetch refused.

| Glue item | Proof |
|---|---|
| Chat -> task -> delegation -> approval -> resume with tool evidence, SSE in seq order | `e2e/delegation.test.ts` |
| Approval wait and resume across a restart (task waiting for approval survives, finishes after approval) | `e2e/restart.test.ts` |
| MCP scoping for CLI agents: per-run token, exactly the agent's tools, gated and audited, change-proposal rule, revoke -> 401 | `e2e/glue.test.ts` ("a CLI agent reaches exactly its own tools"); engine side `packages/engine/test/external.test.ts` |
| Change measurement end to end: applied change measured from the goal's KPI reading after its date -> kept/improved | `e2e/glue.test.ts` ("an applied change is measured") |
| Knowledge watcher routines: one quiet system routine per watcher, removed with it | `e2e/glue.test.ts`; the `knowledge.watch` handler itself in `packages/knowledge/test/routines.test.ts` |
| Skill outcome recording: required skill loaded for its task type, outcome in `/skills/:id` stats | `e2e/outcomes.test.ts` |
| Agent status and spend persistence: over-budget state survives a restart (computed from persisted spend) | `e2e/glue.test.ts` ("over its token budget") |
| Budget per agent: task paused before a run starts, `budget.limit` event, `over-budget` status | `e2e/glue.test.ts` |
| Core platform tools visible to agents (task_report, memory_save, ... next to the agent's own tools) | `e2e/glue.test.ts` (MCP tools/list); in-process through all 46 evals |
| Desktop indicator events: the shell's exact `types=` stream carries agent.status (working -> waiting-approval -> idle), approval.requested -> needs-you notification -> approval.resolved, nothing else | `e2e/delegation.test.ts` (added in this pass) |
| Anti-busy rules: change without evidence rejected, "nothing needed" accepted | `e2e/outcomes.test.ts`, evals `do-nothing` family |
| Memory written in chat, found by search, recalled in a later run | `e2e/outcomes.test.ts`, evals `memory` family (nl and en) |
| Every contract route answers without a 5xx and matches its schema; dashboard served | `e2e/routes.test.ts`, `test/web.test.ts` |
| Desktop engine host starts and stops the real `@teambot/server` | `apps/desktop/test` (commit cf9c4c8) |

## Real server run (step 6)

`node apps/server/src/main.ts serve` with `TEAMBOT_HOME` in a temp folder and `TEAMBOT_PORT=4848`, after checking
that 4848 was free (4747, TeamBot 4, was listening and was never contacted). Results:

- `GET /api/v1/health` 200 `{"ok":true,"version":"5.0.0-alpha.0"}`; without a token, `GET /agents` is 401.
- All 33 parameterless GET routes of `contracts/src/api.ts` answered 200 with the session token (bearer), except
  `/routines/calendar` without its required `from`/`to` query: 400 `invalid-query`, 200 with them. `/agents/:id`
  and `/skills/:id` 200. A fresh home has the chief of staff, the templates, the built-in skills, the system
  routines, `audit/verify` ok, and the provider status (local embeddings, `cli:claude-code` and `acp:opencode`
  found on PATH).
- `POST /chat` with no model configured: the run fails and the thread gets the system message "Het antwoord is
  mislukt: role:act: No model configured for role act". `POST /stop-all` and `/resume-all` 200. `GET /events` is
  `text/event-stream` and streamed run.started, message.created, agent.status.
- Dashboard over HTTP: `/` 200 `text/html`, the hashed JS asset 200 `text/javascript` (203 kB), an SPA route
  (`/runs/xyz`) 200 `text/html`, `/api/v1/session` 200 with the cookie.
- `POST /system/shutdown` 200; the process exited 0, the lock file was released and the WAL checkpointed.

It found two real problems, both fixed and re-checked on a second fresh server:
1. Every start logged `wake timer update failed`: `Unregister-ScheduledTask -ErrorAction SilentlyContinue` still
   makes powershell.exe exit 1 when the task does not exist. Fixed in `packages/automation/src/wake.ts` (unregister
   only a task that exists); verified on this PC against a missing and an existing task in a throwaway Task
   Scheduler folder, which was removed afterwards. The second start logged no warning.
2. A run with no usable model first did skill routing and memory recall (embeddings: on first use the ~130 MB
   local model is downloaded) and only then failed, after 17-32 s. A stop-all in that window reported the run
   stopped while it kept going until the download finished. The engine now picks the model first and races prompt
   preparation against the stop signal (`packages/engine/src/runtime.ts`, `prepare.ts`, `util.ts`). The no-model chat now
   fails in 0.6 s, with no download. Both new tests in `packages/engine/test/runtime.test.ts` fail on the old code.

## Fixed in this pass (commits on v5)

| Commit | What |
|---|---|
| 3097f69 | engine: platform tools accept one evidence form (`source` string or `{kind, ref, title?, url?}`); a call to a tool that was not offered goes to the ToolGate, which refuses and records it (was: refused before the gate, so no audit) |
| 2dd3ad1 | orchestrator: a lead cannot report delegated work as succeeded over a failed or evidence-less subtask (verify step), and the verify-model fallback keeps the evidence check |
| d5fc366 | evals: offline suite runs against the real wiring (`apps/server/src/evals-wiring.ts`); five harness assumptions that only held for the fakes fixed; 46/46 |
| 7f67b11 | automation: clearing a wake task that does not exist is success |
| 0d9c322 | engine: model chosen before prompt preparation; a stop never waits on it |
| c0160ac | server e2e: the desktop shell's event stream carries what its indicator needs |

## Not tested, or not by this pass

- **No real model conversation.** No provider was configured, no local model was running (nothing on 18434), and
  the opt-in `e2e/live.test.ts` (`TEAMBOT_LIVE=1`, one prompt through `cli:claude-code` on the person's own
  subscription) was not run in this pass. Model behaviour is only covered by scripted models.
- **Evals live mode** does not exist yet against the real wiring: `evals-wiring.ts` exports no
  `createModelGateway()`. See `EVALS-RESULTS.md` for what the offline numbers do and do not show (internal model
  calls the scripts leave unanswered, the `guard-policy-never` check that would fail live).
- **`host.control` end to end.** It is published by the computer service on the shared bus (wire.ts passes
  `events: bus`) and tested in `packages/computer/test/host.test.ts` and `apps/desktop/test/pc-control.test.ts`, but
  no real-wiring test drives it: host control needs cua-driver, which is not installed here. `GET /host` answered
  `{"state":"free","queue":[]}` on the real server.
- **Setting a wake timer** (`Register-ScheduledTask ... -WakeToRun`) on this PC: it needs an enabled routine with
  `wakePc`; only the clear path ran against the real Task Scheduler. TB5's task names (`\TeamBot\Engine`,
  `\TeamBot\Wake`) do not collide with TeamBot 4's `\TeamBot Wachter (...)` task.
- **Windows service install** (`teambot service install`) was not run on this PC, to leave Task Scheduler and the
  Startup folder alone; covered by `apps/server/test/service.test.ts` with an injected exec.
- **Phone push and chat channels** with real senders: none configured; covered by the gateway package tests.
- **Routines through the real scheduler in evals**: no scenario runs one; the scheduler and the system-job handlers
  are covered by their package tests and the knowledge routine by the e2e test above.

## Known issues

1. **First run after install waits for the embedding model.** Skill routing and memory recall embed with
   `transformers:Xenova/multilingual-e5-small`, downloaded once (~130 MB) from the Hugging Face hub into
   `<home>/models`. The first real run waits for that before its first model call (about 30 s on this connection).
   Stops and model-less runs no longer wait. Offline the router falls back to lexical ranking and memory recall to
   its timeout, so nothing breaks. Suggested: warm the embedder in the background at engine start. Also note that
   this is a network call beyond the configured AI providers; the gateway supports `allowDownload: false`, but the
   wiring and Settings do not expose it.
2. **Offline evals log noise**: `[memory] capture model call failed; only direct user corrections are kept` goes
   to the console for every scenario run whose script does not answer the capture call (expected fallback, see
   `EVALS-RESULTS.md`).
3. The web build prints a rolldown warning ("module level directive may not be preserved"); the build succeeds
   and the dashboard loads.
