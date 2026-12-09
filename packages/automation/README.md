# @teambot/automation

Durable job queue and routines for TeamBot 5 (plan §3.6, §2.1 wake timers, §8.2). Implements the `Scheduler`
contract (contracts v2, `packages/contracts/src/services.ts`) and adds what only the composition root, the server and
tests call (`AutomationScheduler`: `retry`, `deadLetters`, `stopWork`, `paused`, `runRoutineNow`, `emitAppEvent`,
`summary`, `isRunning`, `tick`, `idle`).

## Usage

```ts
import { createScheduler, createWindowsWakeTimer } from "@teambot/automation";

const scheduler = createScheduler({ db, bus, notifier, orchestrator, goals, wakeTimer: createWindowsWakeTimer(), promptsDir, now });
// register handlers (task.run, knowledge.watch, change.measure, system jobs), then last:
scheduler.start();
// POST /api/v1/hooks/:path -> scheduler.handleWebhook(path, body, { deliveryId, token, authenticated })
// MCP / app events         -> scheduler.emitAppEvent(source, event, data)  (= signal(waitKey.app(source, event)))
// ApprovalService.decide   -> scheduler.signal(waitKey.approval(id), { status })
// Orchestrator, task ends  -> scheduler.signal(waitKey.task(id))
await scheduler.stop();                 // shutdown: graceful
await scheduler.stop({ abort: true });  // kill switch (POST /stop-all); scheduler.start() resumes
```

### Deps (one object)

| Dep | Required | What for |
|---|---|---|
| `db: Db` | yes | All state, namespace `automation` (tables `automation_*`). |
| `bus: EventBus` | yes | Publishes `job.updated`, `routine.fired`, `system`, and `notification` (only when there is no notifier). Listens to `approval.resolved` and `task.updated` as a second source for the same wait keys. |
| `notifier?: Pick<Notifier, "notify">` | no | Routine results and failures. |
| `orchestrator?: Pick<Orchestrator, "submit" \| "getTask" \| "cancel">` (+ optional `listTasks`) | no | Registers the default `routine.run` handler. `cancel` stops the task of a cancelled run; `listTasks` lets a run that crashed between submit and saving the task id adopt its task. Without an orchestrator, register your own `routine.run` handler. |
| `goals?: Pick<GoalService, "get">` | no | `goal-check` routines use the goal's `reviewCron` and run only while the goal is `active`. |
| `wakeTimer?: WakeTimer` | no | `createWindowsWakeTimer()` (task `WAKE_TASK_NAME`) in production, `createDryRunWakeTimer()` in tests. |
| `email?: EmailSource` | no | Mail access for `email` triggers (interface only; no mail client ships here). |
| `fetch?: FetchLike` | no | Feed and page-change polling. Default `createSafeFetch()` (SSRF guard, 2 MB stream cap). An injected fetch must guard itself; the url check below still runs. |
| `now?: Clock`, `logger?`, `locale?`, `timezone?`, `promptsDir?`, `options?` | no | Clock injection, logging, i18n, zone for goal-check cron and daily folding, prompt location, tuning (`pollMs`, `leaseMs`, `maxConcurrent`, `shutdownGraceMs`, `abortWaitMs`, `timeoutGraceMs`, `retentionDays`, ...). |

## How it works

**Jobs.** `enqueue(queue, kind, payload, { runAt, maxAttempts, agentId, routineId })` writes a row; `agentId` is
also taken from an `agent:<id>` queue. Each pass (every `pollMs`, and right after enqueue/signal) claims due jobs
with a conditional UPDATE and a lease, so two processes never run the same job, and the per-queue limit is checked in
that same UPDATE (tested with an interleaved claim from a second connection).
- Every status change publishes `job.updated` (after the transaction commits). The event's payload leaves out
  `event` (outside data, up to 256 KiB) and `$signals`; `jobs()` / GET /jobs return the full job.
- *Leases are renewed by the runner*, not by the handler: a long job without `heartbeat()` is never reclaimed while
  its process lives (Hermes #100401). When a process dies, its lease expires and the next pass requeues the job.
- Retries with exponential backoff (30 s ... 1 h) up to `maxAttempts`; then the job is a dead letter
  (`deadLetters()`, `retry(id)`). `throw new PermanentJobError()` skips retries.
- `ctl.wait(on)` parks the job without using an attempt; `signal(on, data)` requeues it, data in
  `signalData(job, on)` (`payload.$signals[on]`). The handler runs again from the start (re-entrant).
  `ctl.checkpoint(patch)` saves progress in the payload first. Wait keys (`waitKey.*`) are **single-use**: a signal
  with no job parked is kept (7 days) for the job about to park; a repeated signal of a key already seen stores
  nothing (so the owner's signal plus our bus listener never leave a stray pending signal). A repeated signal still
  resumes a job parked on that key at that moment. `signal()` is durable before `start()`.
- Opt-in timeouts: `registerHandler(kind, fn, { timeoutMs })`. The handler is aborted; its job keeps its slot and
  lease until the handler settles, so a retry never overlaps it. A handler that ignores the abort for
  `timeoutGraceMs` (30 s) is abandoned and the job is failed anyway (see "Limits").
- `cancel(id)` aborts `ctl.signal`; `pause/resume({ agentId } | { queue })` (`queue: "*"` pauses all);
  `stopWork(scope)` cancels everything queued/waiting/running in scope. Cancelling a `routine.run` job also cancels
  the task it submitted (also when the cancel lands while `submit` is in flight). Agent queues (`agent:<id>`) run
  one job at a time; other queues run up to `maxConcurrent`.
- `stop()` is graceful: running jobs get `shutdownGraceMs` (10 s) to finish (leases kept fresh), then they are
  aborted and put back in the queue without using an attempt. `stop({ abort: true })` (kill switch) aborts at once
  and puts the jobs back immediately; `start()` again resumes.
- Housekeeping deletes only *finished* jobs (succeeded, cancelled, failed) whose `finishedAt` is older than
  `retentionDays` (30), so dead letters stay visible for 30 days. Queued, running and waiting jobs are never deleted,
  however old (Hermes #132401 deleted multi-day work silently).

**Routines** (`routine = trigger + instruction + agent + budget`).
- With `Routine.job` (system routines, `systemRoutineId(kind)`): the job `job.kind` is enqueued in queue `system`
  with `{ ...job.payload, firedAt, <trigger context>, routineId }`; no agent turn.
- Without `job`: a `routine.run` job in queue `agent:<agentId>`. The default handler renders
  `prompts/automation/routine-run.md` (`routine-run.nl.md` when Settings.locale is `nl`: the text becomes the task's
  goal, which the person reads; the trigger is described in that language too) and submits `{ text, toAgentId, routineId, type: taskType, budget }`
  (`goal-check`: `goalId` and type `goal-review`), checkpoints `submittedAt` and then the task id, waits on
  `waitKey.task(id)` and returns a `RoutineResult` (`nothing` for outcome nothing-needed or a cancelled task,
  `needsYou` for needs-decision; a failed task fails the run). On resume it reads the task from the orchestrator,
  so a signal without data works. A routine without `job` and without `agentId` is refused (ServiceError 400).
- `routine.fired` is published for every new run.
- Time: `cron` (5 fields or `@daily`-style, IANA zone, croner), `interval`, `once`, `goal-check`. Firing is
  exactly-once across processes. `goal-check` uses the goal's `reviewCron`; while the goal is gone or not active,
  slots pass silently (no job, no summary line, not in the calendar, no wake timer) and `runRoutineNow` answers 409.
- Catch-up after downtime per routine: `skip`, `run-once` (one late run with `payload.catchUp.missed`), `run-all`
  (max 50). Missed or skipped slots become one summary line.
- Events: `webhook` (`handleWebhook`: body <= 256 KiB, else 413; callers without a session must send the routine's
  `trigger.token` (constant-time compare), else 401, also for unknown paths so paths are not probed; `deliveryId`
  dedupe after authentication; a burst while a run is still queued and not started becomes one run with the newest
  body and `payload.coalesced`), `app-event`, `feed` (RSS/Atom), `page-change` (page or CSS selector, hash + line
  diff), `email` (injected `EmailSource`, cursor), `folder` (`fs.watch` + snapshot diff, so offline changes are
  seen at start). Polling triggers first record a baseline, then fire only on something new; errors back off (up to
  4 h) and are reported once after 3 failures.
- **SSRF guard** for feed and page-change urls: http(s) only; literal private/loopback/link-local/CGNAT/ULA/
  multicast/reserved addresses (also IPv4 inside IPv6: mapped, NAT64, 6to4; and Teredo), `localhost`, single-label
  and `.local`/`.lan`/`.internal`/... names are refused when the routine is saved and again before every poll. The
  default fetch checks every resolved address of every connection, including each redirect hop (max 5), so DNS names
  pointing inside the network and DNS rebinding are refused as well. Bodies are read as a stream and cut at 2 MB
  (the rest is never downloaded); text is decoded with the charset from Content-Type.
- Event data and the previous run's summary go to the agent inside `<untrusted-data>` fences, JSON-encoded with
  every `<` escaped (`<`), so outside data cannot close a fence.
- While an agent is paused its routines are skipped (one summary line), not queued up. `calendar(from, to)`,
  `runRoutineNow(id)` (404 for an unknown routine).

**Quiet results.** A routine job's result is read as `RoutineResult`; a result without its fields (a system job's
own return value) counts as `nothing`. `nothing` sends no notification and adds a `nothing` line to
`summary(from, to)`; these lines fold into one per routine per local day (`data.count`, `data.firstAt`). With
`quietWhenNothing: false` it becomes a low-priority `info` notification. Other results notify as `info`;
`important` -> `important-change`, `needsYou` -> `needs-you`. A dead routine job notifies `needs-you` once per
distinct error.

**Wake timers.** One Scheduled Task (`WAKE_TASK_NAME` = `\TeamBot\Wake`, WakeToRun, action `cmd /c exit 0`) is kept
at the next `nextRunAt` (minus `wakeLeadMs`, 2 min) of an enabled routine with `wakePc: true`, and removed when
there is none. Tests use `createDryRunWakeTimer()` or an injected PowerShell runner.

## Reuse

Designs ported from Hermes Agent (MIT): missed-run catch-up (`cron/missed_runs.py`) and the page monitor
(`cron/monitor.py`); see `THIRD_PARTY_NOTICES.md`. Ideas (no code) from OpenMausBot: exactly-once occurrence firing,
quiet delivery of "nothing new", wake-before-routine, croner for timezone cron.

## Not done here (needs another package, a contract change or a real machine)

- **Email triggers** need an `EmailSource` from elsewhere (gateway or an MCP mail server); without one, email
  routines poll nothing and one `system` warning is published.
- **App events** arrive only when the server or the MCP hub calls `emitAppEvent`/`signal`; this package does not
  subscribe to MCP itself.
- **Approvals decided while the scheduler is stopped** reach a parked job because the ApprovalService signals
  `waitKey.approval(id)` directly (contracts v2, durable before `start()`); this package's own `approval.resolved`
  listener only sees events while it runs and does not replay the event log.
- **Crash between submit and saving the task id**: closed when the orchestrator dep includes `listTasks` (the run
  adopts its task by `routineId` and `createdAt`); without `listTasks` such a crash can submit the task twice.
- **Daily summary text**: this package stores structured lines (`summary()`); the Notifier's `notifier.summary`
  job renders and sends them.
- **Per-routine model, run time limit, "same conversation" continuity and an overlap policy (skip vs queue)** need
  fields on `Routine` that contracts v2 does not have. Today an agent queue runs one routine job at a time and webhook
  bursts coalesce, but a time-triggered run is queued even when the previous run's task is still going.
- **Folder triggers** ignore changes made while a run of the same routine is active (so a routine does not
  re-trigger on its own output); snapshots are capped at 5,000 files.
- **A handler that ignores its abort signal** cannot be killed (JavaScript has no way to stop a promise): after an
  opt-in timeout plus `timeoutGraceMs` it is abandoned, the job fails and may be retried while the old handler still
  runs. Handlers must honour `ctl.signal`.
- **Wake from sleep** is verified only through the generated script (dry-run or injected runner in tests). Waking a
  sleeping PC also needs "Allow wake timers" on in the Windows power plan; not tested on a sleeping machine.
