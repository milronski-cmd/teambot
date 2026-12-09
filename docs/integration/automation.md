# automation (createScheduler) - integration v2

## Change for contracts v2
- Job: `agentId`, `routineId`, `result`, `finishedAt`. `JobControl.checkpoint(patch)`. Publish `job.updated` on
  every status change and `routine.fired`.
- Scheduler contract methods: `getJob`, `jobs(filter)`, `cancel(jobId)`, `pause/resume(scope)`,
  `handleWebhook(path, body, { deliveryId, token, authenticated })`, `registerHandler(kind, h, { timeoutMs })`,
  `stop({ abort })` (abort = kill switch: abort handlers at once, jobs back to queued without using an attempt).
  `retry`, `deadLetters`, `stopWork`, `paused`, `runRoutineNow`, `emitAppEvent`, `summary` stay on
  `AutomationScheduler`.
- Routines: with `job` set, enqueue `job.kind` with `{ ...job.payload, routineId }` (no agent). Without `job`, the
  `routine.run` job submits `{ text: instruction, toAgentId: agentId, type: taskType, routineId }`, checkpoints the
  task id, waits on `waitKey.task(taskId)` and returns a `RoutineResult` (nothing = outcome nothing-needed).
  `agentId` is optional in the schema: a routine without `job` and without `agentId` is invalid (ServiceError 400).
- `goal-check` trigger: a `goal-review` task with `Assignment.goalId`; skip (no job) when the goal is gone or not
  active.
- Webhooks: check `trigger.token` unless the call is authenticated.
- `signal(on)` must work durably before `start()` (approvals decided during startup are kept as pending signals).
- Wake timers use `WAKE_TASK_NAME` from contracts.
- `SchedulerDeps.orchestrator` also takes `cancel`: `stopWork`/`cancel` cancel the submitted task (payload.taskId).

## Finish in-package
- SSRF guard for feed and page-change URLs (no loopback/private addresses).
- `fetchText`: stop reading at 2 MB (stream), do not buffer the whole body.
- Put the previous run's summary inside the untrusted fence of the prompt.
- Coalesce webhook bursts per routine (one queued job, the newest body).
- Purge dead letters older than 30 days (keep them visible until then).
