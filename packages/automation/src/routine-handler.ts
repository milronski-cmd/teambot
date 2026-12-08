import type { Orchestrator, Routine, Task, Trigger } from "@teambot/contracts";
import { PermanentJobError } from "./errors.ts";
import { loadPrompt, renderPrompt } from "./prompts.ts";
import { signalData } from "./queue.ts";
import type { JobControl, JobRecord } from "./types.ts";

export const ROUTINE_JOB_KIND = "routine.run";

const TERMINAL: Task["status"][] = ["done", "failed", "cancelled"];
const MAX_EVENT_CHARS = 8000;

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

export const isTerminalTask = (status: string): boolean => (TERMINAL as string[]).includes(status);

/**
 * Security invariant: outside data must not be able to close the <untrusted-data> fence. The event is JSON, so every
 * "<" sits inside a string and "\u003c" keeps it valid JSON; the source label goes into an attribute.
 */
const fenceJson = (json: string): string => json.replaceAll("<", "\\u003c");
const fenceLabel = (s: string): string => s.replace(/[<>"\r\n]/g, "").slice(0, 300);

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

function resultFrom(sig: TaskSignal, taskId: string): Record<string, unknown> {
  if (sig.status === "failed") throw new PermanentJobError(sig.summary || `task ${taskId} failed`);
  if (sig.status === "cancelled") return { nothing: true, cancelled: true, taskId };
  if (sig.outcome === "nothing-needed") return { nothing: true, summary: sig.summary ?? "", taskId };
  return { summary: sig.summary ?? "", outcome: sig.outcome, taskId, needsYou: sig.outcome === "needs-decision" };
}

/**
 * Default "routine.run" handler: submits the run as a task for the routine's agent, then parks durably on
 * "task:<id>" until the orchestrator reports the task finished. A crash after submit does not submit twice:
 * the task id is checkpointed before the job parks.
 */
export function createRoutineHandler(deps: {
  orchestrator: Pick<Orchestrator, "submit" | "getTask">;
  routine: (id: string) => Routine | undefined;
  previousSummary: (routineId: string) => string | undefined;
  promptsDir: string;
}) {
  let template: string | undefined;
  return async (job: JobRecord, ctl: JobControl): Promise<unknown> => {
    const p = job.payload;
    const routine = deps.routine(String(p.routineId));
    if (!routine) return { nothing: true, reason: "routine-removed" };

    const known = typeof p.taskId === "string" ? p.taskId : undefined;
    if (known) {
      const sig = signalData(job, `task:${known}`) as TaskSignal | undefined;
      const task = sig ? undefined : deps.orchestrator.getTask(known);
      if (!sig && !task) throw new PermanentJobError(`task ${known} no longer exists`);
      const final = sig ?? (task && isTerminalTask(task.status) ? taskSignal(task) : undefined);
      if (final) return resultFrom(final, known);
      ctl.wait(`task:${known}`);
    }

    template ??= loadPrompt(deps.promptsDir, "routine-run");
    const event = p.event === undefined ? undefined : fenceJson(JSON.stringify(p.event, null, 2));
    const missed = p.catchUp && typeof p.catchUp === "object" ? Number((p.catchUp as { missed?: number }).missed ?? 0) : 0;
    const catchUp = p.late === true || missed > 0 ? String(missed) : undefined;
    const text = renderPrompt(template, {
      instruction: routine.instruction,
      routineName: routine.name,
      trigger: describeTrigger(routine.trigger),
      scheduledFor: String(p.scheduledFor ?? p.firedAt ?? ""),
      catchUp,
      previous: deps.previousSummary(routine.id)?.slice(0, 2000),
      event: event && event.length > MAX_EVENT_CHARS ? `${event.slice(0, MAX_EVENT_CHARS)}\n…` : event,
      eventSource: fenceLabel(typeof p.eventSource === "string" ? p.eventSource : routine.trigger.kind),
    });
    const assignment: Parameters<Orchestrator["submit"]>[0] = { text, toAgentId: routine.agentId, budget: routine.budget, attachments: [], channel: "routine" };
    if (routine.taskType) assignment.type = routine.taskType;
    const task = await deps.orchestrator.submit(assignment, routine.id);
    ctl.checkpoint({ taskId: task.id });
    const current = deps.orchestrator.getTask(task.id) ?? task;
    if (isTerminalTask(current.status)) return resultFrom(taskSignal(current), task.id);
    ctl.wait(`task:${task.id}`);
  };
}
