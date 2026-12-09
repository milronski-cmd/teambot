import { z } from "zod";
import { Budget, Evidence, Id, Timestamp, Usage } from "./common.ts";

/** The chief of staff works through these steps for every assignment. */
export const TaskStep = z.enum(["understand", "research", "plan", "delegate", "verify", "report"]);
export type TaskStep = z.infer<typeof TaskStep>;

export const TaskStatus = z.enum([
  "queued",
  "running",
  "waiting-approval",
  "waiting-user",
  "blocked",
  "paused",
  "done",
  "failed",
  "cancelled",
]);
export type TaskStatus = z.infer<typeof TaskStatus>;

/**
 * Outcome of a finished task. "nothing-needed" is a valid, often the best, result:
 * agents are judged on results, never on activity.
 */
export const TaskOutcome = z.enum(["succeeded", "nothing-needed", "partially", "failed", "needs-decision"]);
export type TaskOutcome = z.infer<typeof TaskOutcome>;

/** Tasks are data, not prose. Exactly one owner. */
export const Task = z.object({
  id: Id,
  title: z.string(),
  goal: z.string(),
  context: z.string().default(""),
  /**
   * Task type, e.g. "seo-audit", "domain-choice", "content-rewrite". The skills engine maps
   * types to required skills; a task of a type with a required skill cannot start without it.
   */
  type: z.string().default("general"),
  doneWhen: z.array(z.string()).default([]),
  requiredEvidence: z.array(z.string()).default([]),
  ownerAgentId: Id,
  createdBy: z.union([z.literal("user"), Id]),
  parentTaskId: Id.optional(),
  goalId: Id.optional(),
  /** Chat thread the task was started from; questions and the result are posted there. */
  threadId: Id.optional(),
  /** Routine that fired this task (Today folds quiet results per routine). */
  routineId: Id.optional(),
  priority: z.enum(["low", "normal", "high", "important"]).default("normal"),
  budget: Budget.default({}),
  deadline: Timestamp.optional(),
  /** Planned start: a queued task does not start before it (a follow-up check). Optional; older clients ignore it. */
  startAt: Timestamp.optional(),
  status: TaskStatus.default("queued"),
  step: TaskStep.default("understand"),
  /** Resource keys this task has claimed (see change.ts); others wait or coordinate. */
  claims: z.array(z.string()).default([]),
  result: z
    .object({
      outcome: TaskOutcome,
      summary: z.string(),
      evidence: z.array(Evidence).default([]),
      followUps: z.array(z.object({ title: z.string(), at: Timestamp.optional() })).default([]),
    })
    .optional(),
  usage: Usage.default({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Task = z.infer<typeof Task>;

/** What the user (or an agent) hands in; the orchestrator turns it into a Task. */
export const Assignment = z.object({
  text: z.string().min(1),
  toAgentId: Id.optional(),
  goalId: Id.optional(),
  type: z.string().optional(),
  doneWhen: z.array(z.string()).optional(),
  priority: Task.shape.priority.optional(),
  budget: Budget.optional(),
  deadline: Timestamp.optional(),
  attachments: z.array(z.object({ name: z.string(), path: z.string() })).default([]),
  channel: z.string().optional(),
  threadId: Id.optional(),
  routineId: Id.optional(),
  parentTaskId: Id.optional(),
});
export type Assignment = z.infer<typeof Assignment>;

/** One record of the chief's fixed steps (plus stuck-ladder rungs and rework), for the task view. */
export const TaskStepRecord = z.object({
  taskId: Id,
  step: z.string(),
  runId: Id.optional(),
  output: z.unknown(),
  at: Timestamp,
});
export type TaskStepRecord = z.infer<typeof TaskStepRecord>;

/**
 * How a run ended (mechanics). The agent's verdict on the work is Run.report.outcome:
 *  - running: turn in progress · waiting-approval: in progress, blocked on an approval (derived from
 *    approval.requested / approval.resolved events that carry the runId)
 *  - succeeded: ended normally (also when the agent reports outcome "failed")
 *  - paused: ended early, the work continues in a new run: report.outcome "ask-user" or "paused" (reason + retryAt)
 *  - stopped: by the user, the kill switch, max steps or the loop guard (report.outcome "stuck" for the last two)
 *  - failed: an error, or "interrupted" by a restart (report.reason "interrupted"); the owning task re-runs it
 */
export const RunStatus = z.enum(["running", "waiting-approval", "paused", "succeeded", "failed", "stopped"]);
export type RunStatus = z.infer<typeof RunStatus>;

/** One subtask the orchestrator creates (durably) after a turn that reported outcome "delegate". */
export const SubtaskSpec = z.object({
  /** Exactly one owner: an agent slug or id. */
  agent: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().min(1),
  context: z.string().default(""),
  type: z.string().optional(),
  doneWhen: z.array(z.string()).default([]),
  requiredEvidence: z.array(z.string()).default([]),
  claims: z.array(z.string().min(3)).default([]),
});
export type SubtaskSpec = z.infer<typeof SubtaskSpec>;

/**
 * What the turn asks the orchestrator to do next: a TaskOutcome (task finished), "delegate" (create `subtasks`,
 * wait for all of them, then run the owner again to combine), "ask-user" (task waits for `question`),
 * "stuck" (go up the stuck ladder: retry → other approach → consult a colleague → ask the user → fail),
 * "paused" (budget, model or usage limit; resume at retryAt or when the person resumes the task).
 */
export const RunOutcome = z.enum([...TaskOutcome.options, "delegate", "ask-user", "stuck", "paused"]);
export type RunOutcome = z.infer<typeof RunOutcome>;

/**
 * Structured end of a run. Agents produce it with the task_report tool (or ask_user); the engine produces it
 * for escalations (by "engine", with reason). Task runs always end with a report; chat runs may not.
 */
export const RunReport = z.object({
  outcome: RunOutcome,
  summary: z.string(),
  evidence: z.array(Evidence).default([]),
  findings: z.array(z.string()).default([]),
  plan: z.array(z.string()).default([]),
  subtasks: z.array(SubtaskSpec).default([]),
  followUps: z.array(z.object({ title: z.string(), at: Timestamp.optional() })).default([]),
  question: z.object({ text: z.string(), options: z.array(z.string()).default([]) }).optional(),
  by: z.enum(["agent", "engine"]),
  reason: z.enum(["loop-detected", "max-steps", "no-report", "budget-exceeded", "paused-for-model", "usage-limit", "interrupted"]).optional(),
  retryAt: Timestamp.optional(),
});
export type RunReport = z.infer<typeof RunReport>;

/** One execution of an agent on a task (or a chat turn). Its trace is the event stream filtered by runId. */
export const Run = z.object({
  id: Id,
  agentId: Id,
  taskId: Id.optional(),
  threadId: Id.optional(),
  model: z.string(),
  status: RunStatus,
  /** Skills actually loaded in this run, taken from the trace (not self-reported). */
  skillsLoaded: z.array(z.object({ skillId: z.string(), version: z.string(), at: Timestamp })).default([]),
  /** Persisted after every step, so spend shown per run survives restarts. */
  usage: Usage.default({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }),
  report: RunReport.optional(),
  /** Final assistant text (capped at 20k characters); run.text deltas are not persisted. */
  output: z.string().optional(),
  error: z.string().optional(),
  startedAt: Timestamp,
  endedAt: Timestamp.optional(),
});
export type Run = z.infer<typeof Run>;
