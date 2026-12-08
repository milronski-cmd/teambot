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
  priority: z.enum(["low", "normal", "high", "important"]).default("normal"),
  budget: Budget.default({}),
  deadline: Timestamp.optional(),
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
});
export type Assignment = z.infer<typeof Assignment>;

export const RunStatus = z.enum(["running", "waiting-approval", "paused", "succeeded", "failed", "stopped"]);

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
  usage: Usage.default({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }),
  error: z.string().optional(),
  startedAt: Timestamp,
  endedAt: Timestamp.optional(),
});
export type Run = z.infer<typeof Run>;
