# orchestrator (createOrchestrator, createAgentRegistry, createThreadStore, createGoalService) - integration v2

## Change for contracts v2
- Turns end with `Run.report` (RunReport). Delete the WorkOutput extraction (prompt + cheap-model fallback):
  - a TaskOutcome -> verify (for delegated work, publish task.updated with step "verify") and finish the task;
  - `delegate` -> create `report.subtasks` durably (`ctl.checkpoint` the created ids before parking), wait on
    `waitKey.task(id)` for each, then run the owner again to combine;
  - `ask-user` -> task `waiting-user`, post `report.question` in the task's thread;
  - `stuck` -> next rung of the stuck ladder; `paused` -> task `paused`, wait on `waitKey.timer(retryAt)` when set.
- Use `runtime.start(req)` for chat (return `{ run, threadId }` at once) and `await done` inside the task.run job.
  Delete the `awaitedRun` early-return path; derive task `waiting-approval` from `approval.requested` /
  `approval.resolved` events that carry the taskId.
- Orchestrator interface: `answer(taskId, text)` (ServiceError 409 when not waiting-user), `steps(taskId)`
  (TaskStepRecord), `listTasks({ goalId })`, `chat({ attachments })`. A chat message in a thread whose task waits for
  the user is that task's answer (fixes the review item); a paused waiting-user task keeps its question on resume.
- Assignment `threadId`, `routineId`, `parentTaskId` -> stored on Task (`threadId`, `routineId`). Results and
  questions go to `task.threadId`.
- Signal `waitKey.task(id)` when a task reaches done, failed or cancelled. On cancel/pause, cancel parked jobs
  with `scheduler.cancel(jobId)`.
- Registry: `templates()`, `installTemplate(slug, overrides)`, `draftAgent(description)` (autonomy <= 2, non-read
  kinds on "ask") are contract methods; model default `"role:act"`. `status(id)` is computed from durable state:
  `runtime.list({ agentId, status: ["running", "waiting-approval"] })`, open tasks, and
  `budget.spent({ agentId, period: "day" })` for `spentTodayUsd`. No in-memory status.
- ThreadStore: `get(threadId)`; `append` publishes `message.created` (the gateway forwards agent replies).
- Goals: `remove(id)` also removes the review routine; review routines use the `goal-check` trigger with `goalId`
  (no `[goal:<id>]` marker); publish `goal.updated`.
- Platform tools you own: `task_create` (internal, base false: only agents whose access lists it, normally the
  chief), `task_status` (read), `resource_claim` (internal), and the new `kpi_record` (internal: records a KpiReading
  with tool evidence checked through `ctx.lookupCall`).
- `Budget.usdPerTask` is enforced here, from `Task.usage` (sum of its runs), before each turn.
- `now?: Clock` in every factory.

## Finish in-package
- Claims: release a task's claims when it is paused; re-claim on resume.
- Goal review "no-data": after two reviews without data send one needs-you notice that the goal has no
  measurements, then stay quiet.
- Remove `limits.chatHistory` duplication: the composition root passes `chatHistory: 0` because the engine loads
  thread history itself.
