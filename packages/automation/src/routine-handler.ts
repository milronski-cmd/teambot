import { JOB_KIND, waitKey, type Assignment, type Clock, type Job, type JobControl, type RoutineResult, type Routine, type Task, type Trigger } from "@teambot/contracts";
import { PermanentJobError } from "./errors.ts";
import { loadPrompt, renderPrompt } from "./prompts.ts";
import { signalData } from "./queue.ts";
import type { SchedulerDeps } from "./types.ts";

export const ROUTINE_JOB_KIND = JOB_KIND.routineRun;

const TERMINAL: Task["status"][] = ["done", "failed", "cancelled"];
const MAX_EVENT_CHARS = 8000;
const MAX_PREVIOUS_CHARS = 2000;

export interface TaskSignal {
  status: Task["status"];
  outcome?: string;
  summary?: string;
}

export const taskSignal = (t: Task): TaskSignal => {
  const s: TaskSignal = { status: t.status };
  if (t.result?.outcome) s.outcome = t.result.outcome;
  if (t.result?.summary) s.summary = t.result.summary;
  return s;
};

export const isTerminalTask = (status: unknown): boolean => typeof status === "string" && (TERMINAL as string[]).includes(status);

/**
 * Security invariant: outside data must not be able to close the <untrusted-data> fence. Fenced values are JSON, so
 * every "<" sits inside a string and "<" keeps it valid JSON; the source label goes into an attribute.
 */
export const fenceJson = (value: unknown): string => JSON.stringify(value, null, 2).replaceAll("<", "\\u003c");
const fenceLabel = (s: string): string => s.replace(/[<>"\r\n]/g, "").slice(0, 300);
const capped = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}\n…` : s);

export function describeTrigger(t: Trigger): string {
  switch (t.kind) {
    case "cron":
      return `cron "${t.expr}" (${t.tz})`;
    case "interval":
      return `every ${t.everyMinutes} min`;
    case "once":
      return `once at ${t.at}`;
    case "webhook":
      return `webhook /${t.path.replace(/^\/+/, "")}`;
    case "feed":
      return `feed ${t.url}`;
    case "page-change":
      return `page change ${t.url}${t.selector ? ` (${t.selector})` : ""}`;
    case "folder":
      return `folder ${t.path}`;
    case "email":
      return `email matching "${t.filter}"`;
    case "app-event":
      return `app event ${t.source}:${t.event}`;
    case "goal-check":
      return `goal check ${t.goalId}`;
  }
}

export type RoutineRunResult = RoutineResult & { taskId: string; outcome?: string; cancelled?: boolean };

/** Maps a finished task to the routine's result. A failed task (or outcome "failed") is a failed run. */
function resultFrom(sig: TaskSignal, taskId: string): RoutineRunResult {
  const summary = sig.summary ?? "";
  if (sig.status === "failed" || sig.outcome === "failed") throw new PermanentJobError(summary || `task ${taskId} failed`);
  const base = { important: false, needsYou: false, taskId };
  if (sig.status === "cancelled") return { ...base, nothing: true, cancelled: true };
  if (sig.outcome === "nothing-needed") return { ...base, nothing: true, summary, outcome: sig.outcome };
  return { ...base, nothing: false, summary, needsYou: sig.outcome === "needs-decision", ...(sig.outcome ? { outcome: sig.outcome } : {}) };
}

export interface RoutineHandlerDeps {
  orchestrator: NonNullable<SchedulerDeps["orchestrator"]>;
  routine: (id: string) => Routine | undefined;
  previousSummary: (routineId: string) => string | undefined;
  /** True when another job of the routine already holds this task (so it cannot be adopted). */
  taskTaken: (routineId: string, taskId: string, jobId: string) => boolean;
  promptsDir: string;
  now: Clock;
}

/**
 * Default "routine.run" handler: submits the routine's instruction as a task for its agent, then parks durably on
 * waitKey.task(id) until the orchestrator reports the task finished, and returns a RoutineResult. Re-entrant:
 *  - the task id is checkpointed before the job parks, so a restart never submits twice;
 *  - `submittedAt` is checkpointed before submit; a run that crashed between submit and saving the task id adopts the
 *    task it submitted (same routine, created at or after submittedAt, not held by another job) via listTasks.
 */
export function createRoutineHandler(deps: RoutineHandlerDeps) {
  let template: string | undefined;
  const { orchestrator } = deps;

  const awaitTask = (taskId: string, job: Job, ctl: JobControl): RoutineRunResult => {
    const task = orchestrator.getTask(taskId);
    if (task && isTerminalTask(task.status)) return resultFrom(taskSignal(task), taskId);
    if (!task) {
      const sig = signalData(job, waitKey.task(taskId));
      if (sig && isTerminalTask(sig.status)) return resultFrom(sig as unknown as TaskSignal, taskId);
      throw new PermanentJobError(`task ${taskId} no longer exists`);
    }
    return ctl.wait(waitKey.task(taskId));
  };

  const adoptOrphan = (routine: Routine, job: Job): string | undefined => {
    const since = typeof job.payload.submittedAt === "string" ? Date.parse(job.payload.submittedAt) : NaN;
    if (Number.isNaN(since) || !orchestrator.listTasks) return undefined;
    const filter = routine.agentId ? { agentId: routine.agentId } : {};
    return orchestrator
      .listTasks(filter)
      .filter((t) => t.routineId === routine.id && Date.parse(t.createdAt) >= since && !deps.taskTaken(routine.id, t.id, job.id))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]?.id;
  };

  return async (job: Job, ctl: JobControl): Promise<RoutineRunResult | RoutineResult> => {
    const p = job.payload;
    const routine = deps.routine(String(p.routineId));
    if (!routine) return { nothing: true, important: false, needsYou: false, summary: "routine removed" };
    if (!routine.agentId) throw new PermanentJobError(`routine ${routine.id} has no agent to run it`);

    const known = typeof p.taskId === "string" ? p.taskId : adoptOrphan(routine, job);
    if (known) {
      if (known !== p.taskId) ctl.checkpoint({ taskId: known });
      return awaitTask(known, job, ctl);
    }

    template ??= loadPrompt(deps.promptsDir, "routine-run");
    const missed = p.catchUp && typeof p.catchUp === "object" ? Number((p.catchUp as { missed?: number }).missed ?? 0) : 0;
    const previous = deps.previousSummary(routine.id);
    const text = renderPrompt(template, {
      instruction: routine.instruction,
      routineName: routine.name,
      trigger: describeTrigger(routine.trigger),
      scheduledFor: String(p.scheduledFor ?? p.firedAt ?? ""),
      catchUp: p.late === true || missed > 0 ? String(missed) : undefined,
      coalesced: typeof p.coalesced === "number" && p.coalesced > 0 ? String(p.coalesced) : undefined,
      previous: previous ? fenceJson(capped(previous, MAX_PREVIOUS_CHARS)) : undefined,
      event: p.event === undefined ? undefined : capped(fenceJson(p.event), MAX_EVENT_CHARS),
      eventSource: fenceLabel(typeof p.eventSource === "string" ? p.eventSource : routine.trigger.kind),
    });
    const assignment: Assignment = {
      text,
      toAgentId: routine.agentId,
      routineId: routine.id,
      budget: routine.budget,
      attachments: [],
    };
    if (routine.trigger.kind === "goal-check") {
      assignment.goalId = routine.trigger.goalId;
      assignment.type = routine.taskType ?? "goal-review";
    } else if (routine.taskType) assignment.type = routine.taskType;

    ctl.checkpoint({ submittedAt: deps.now().toISOString() });
    if (ctl.signal.aborted) throw ctl.signal.reason;
    const task = await orchestrator.submit(assignment, routine.id);
    ctl.checkpoint({ taskId: task.id });
    return awaitTask(task.id, { ...job, payload: { ...job.payload, taskId: task.id } }, ctl);
  };
}
