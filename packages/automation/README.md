# @teambot/automation

Durable job queue and routines for TeamBot 5 (plan §3.6, §2.1 wake timers, §8.2). Implements the `Scheduler`
contract from `packages/contracts/src/services.ts` and adds the operations the server and dashboard need
(`AutomationScheduler`).

## Usage

```ts
import { createScheduler, createWindowsWakeTimer } from "@teambot/automation";

const scheduler = createScheduler({ db, bus, notifier, orchestrator, goals, wakeTimer: createWindowsWakeTimer() });
scheduler.start();
// HTTP: POST /hooks/:path  ->  scheduler.handleWebhook(path, body, { deliveryId })
// MCP app events           ->  scheduler.emitAppEvent(source, event, data)  (same as signal("app:<source>:<event>"))
// ApprovalService.waitFor  ->  a job calls ctl.wait(`approval:${id}`); "approval.resolved" events resume it
await scheduler.stop();
```

### Deps (one object)

| Dep | Required | What for |
|---|---|---|
| `db: Db` | yes | All state, namespace `automation` (tables `automation_*`). |
| `bus: EventBus` | yes | Publishes `routine.fired`, `system`, and `notification` (when no notifier). Listens to `approval.resolved` and `task.updated` to resume parked jobs. |
| `notifier?: Notifier` | no | Routine results and failures. Without it, `notification` events go on the bus. |
| `orchestrator?: Pick<Orchestrator, "submit" \| "getTask">` | no | Registers the default `routine.run` handler: each run becomes a task for the routine's agent; the job parks durably on `task:<id>` until the task finishes. Without it, register your own `routine.run` handler. |
| `goals?: Pick<GoalService, "get">` | no | `goal-check` routines use the goal's `reviewCron` (default `0 8 * * 1`). |
| `wakeTimer?: WakeTimer` | no | `createWindowsWakeTimer()` in production, `createDryRunWakeTimer()` in tests. Without it, no wake timer. |
| `email?: EmailSource` | no | Mail access for `email` triggers (interface only; no mail client ships here). |
| `fetch?: FetchLike` | no | For feed and page-change polling; defaults to global `fetch`. |
| `now?`, `logger?`, `locale?` (`nl`/`en`), `timezone?`, `promptsDir?`, `options?` | no | Clock injection for tests, logging, i18n, goal-check zone, prompt location, tuning (`pollMs`, `leaseMs`, `maxConcurrent`, `graceMs`, `pollMinutes`, `retentionDays`, …). |

## How it works

**Jobs.** `enqueue(queue, kind, payload, { runAt, maxAttempts })` writes a row. Each pass (every `pollMs`, and right
after enqueue/signal) claims due jobs with a conditional UPDATE and a lease, so two processes never run the same job.
- *Leases are renewed by the runner*, not by the handler. A job that runs for hours without calling `heartbeat()` is
  never reclaimed while its process lives (the Hermes #100401 bug: a heartbeat deadlock killed every job over 60 s).
  Only when a process dies does its lease expire; the next pass requeues the job (or fails it with a clear reason
  once out of attempts).
- Retries with exponential backoff (30 s, 1 min, … max 1 h) up to `maxAttempts`; then the job is a dead letter
  (`status: "failed"`, see `deadLetters()`, `retry(id)`). `throw new PermanentJobError()` skips retries.
- `ctl.wait(on)` parks the job (`status: "waiting"`) without using an attempt; `signal(on, data)` requeues it with
  `data` available through `signalData(job, on)`. A signal that arrives before the job parks is kept (7 days), so
  there is no lost-wakeup race. `timer:<iso>` waits resume by themselves. Waiting jobs survive restarts.
- `ctl.checkpoint(patch)` persists progress in the payload (used to make "submit task, then wait" idempotent).
- Opt-in timeouts: `registerHandler(kind, fn, { timeoutMs })`. Default is no timeout.
- `cancel(id)` (aborts `ctl.signal` when running), `pause/resume({ agentId } | { queue })` (`queue: "*"` pauses all),
  `stopWork(scope)` cancels everything queued/waiting/running in scope. Agent queues (`agent:<id>`) run one job at a
  time; other queues run up to `maxConcurrent`.
- Housekeeping deletes only *finished* jobs (succeeded/cancelled) older than `retentionDays` (30) and reports the
  count. Running, waiting, queued and failed jobs are never deleted (Hermes #132401 deleted multi-day work silently).
- Graceful `stop()` aborts running jobs and puts unfinished ones back in the queue without using an attempt.

**Routines** (`routine = trigger + instruction + agent + budget`). Every run is a `routine.run` job in queue
`agent:<agentId>`; `routine.fired` is published.
- Time: `cron` (5 fields or `@daily`-style, IANA timezone, via croner), `interval`, `once`, `goal-check`.
  Firing is exactly-once across processes (conditional update of `next_run_at` in the same transaction as the enqueue).
- Catch-up after downtime per routine: a slot at most `graceMs` (5 min) late is on time. Otherwise `skip` runs
  nothing, `run-once` runs one late run that knows how many were missed (`payload.catchUp.missed`), `run-all` runs
  every missed slot (max 50). Missed or skipped slots become one summary line. A routine that is enabled again does
  not catch up the period it was off.
- Events: `webhook` (`handleWebhook`, body ≤ 256 KiB, optional `deliveryId` dedupe), `app-event` (signal
  `app:<source>:<event>`), `feed` (RSS/Atom), `page-change` (whole page or CSS selector, hash + line diff), `email`
  (injected `EmailSource`, cursor), `folder` (`fs.watch` recursive + snapshot diff, so changes made while TeamBot was
  off are noticed at start unless `catchUp: "skip"`). Polling triggers (default every 15 min) first record a baseline
  and fire only on something new; errors back off (up to 4 h) and are reported once after 3 failures. A folder
  watcher that cannot start (missing folder) or errors out is retried with the same backoff. An email poll is
  given an abort signal and abandoned after 60 s or on `stop()`.
- Event data is passed to the agent inside `<untrusted-data>` (prompt `prompts/automation/routine-run.md`); every `<`
  in the data is escaped (`\u003c`) so the data cannot close the fence.
- A routine whose schedule cannot be computed (e.g. a goal's `reviewCron` that no longer parses) is skipped and
  reported once as a `system` event; other routines and jobs keep running.
- `retry(id)` on a dead `routine.run` job starts a fresh run (new task), it does not replay the failed task.
- While an agent is paused its routines are skipped (one summary line), not queued up.
- `calendar(from, to)`: upcoming runs of time-based routines. `runRoutineNow(id)`.

**Quiet results.** A `routine.run` job result `{ nothing: true, summary? }` sends no notification; it only adds a
`nothing` line to `summary(from, to)` (the daily summary renders these). With `quietWhenNothing: false` it becomes a
low-priority `info` notification. Other results notify as `info`; `{ important: true }` → `important-change`,
`{ needsYou: true }` → `needs-you`. A failed run (dead letter) notifies `needs-you` once per distinct error.

**Wake timers.** One Scheduled Task (`\TeamBot\Wake`, WakeToRun, action `cmd /c exit 0`) is kept at the next
`nextRunAt` (minus `wakeLeadMs`, 2 min) of an enabled routine with `wakePc: true`, and removed when there is none.
Waking also needs "Allow wake timers" on in the Windows power plan. The service must be running to do the work;
the wake only gets the PC out of sleep. Tests use `createDryRunWakeTimer()` or an injected PowerShell runner.

## Reuse

Designs ported from Hermes Agent (MIT): missed-run catch-up (`cron/missed_runs.py`) and the page monitor
(`cron/monitor.py`); see `THIRD_PARTY_NOTICES.md`. Ideas (no code) from OpenMausBot: exactly-once occurrence
firing, quiet delivery of "nothing new", wake-before-routine, croner for timezone cron.

## Nog niet gedaan

- No real mail client: `email` triggers need an `EmailSource` from elsewhere (gateway or an MCP mail server).
- `app-event` relies on the caller (server/MCP hub) calling `emitAppEvent`/`signal`; no MCP subscription here.
- Webhook signature checking (HMAC per routine) is not implemented; the server must authenticate the request.
- No SSRF guard for feed/page URLs (private-network addresses are allowed, which suits a local-first install).
- Folder triggers absorb file changes made while a run of the same routine is active (prevents a routine
  re-triggering itself on its own output); snapshots are capped at 5,000 files.
- Event-triggered runs are not coalesced: a burst of webhooks makes one job each (agent queue runs them in turn).
- Per-routine model, run time limit, "same conversation" continuity and overlap policy (skip vs queue) from OMB.
- No `job.*` events on the bus (contract has none); the dashboard has to poll `jobs()`.
- Daily summary text itself: this package stores structured lines (`summary()`); rendering is for the orchestrator.
- Wake timer is only exercised with a dry-run/injected runner in tests; not verified against a real sleeping PC.
- `stopWork`/`cancel` stop the job but not a task already submitted to the orchestrator (deps only `submit`/`getTask`).
- A `goal-check` routine whose goal was deleted keeps running on the default cron (`0 8 * * 1`).
- Dead letters (`failed` jobs) are never purged; they stay until the user retries or the data is cleaned by hand.
- Approvals resolved while the scheduler is not subscribed (before `start()`) are not replayed from the event log.
