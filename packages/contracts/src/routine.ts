import { z } from "zod";
import { Budget, Id, Timestamp } from "./common.ts";

export const Trigger = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cron"), expr: z.string(), tz: z.string().default("Europe/Amsterdam") }),
  z.object({ kind: z.literal("interval"), everyMinutes: z.number().int().positive() }),
  z.object({ kind: z.literal("once"), at: Timestamp }),
  /**
   * POST /api/v1/hooks/<path>. Callers without an API session must send `token` (header x-teambot-hook-token or
   * ?token=); a webhook routine without a token only accepts authenticated API callers.
   */
  z.object({ kind: z.literal("webhook"), path: z.string(), token: z.string().min(16).optional() }),
  z.object({ kind: z.literal("feed"), url: z.string() }),
  z.object({ kind: z.literal("page-change"), url: z.string(), selector: z.string().optional() }),
  z.object({ kind: z.literal("folder"), path: z.string() }),
  z.object({ kind: z.literal("email"), filter: z.string() }),
  z.object({ kind: z.literal("app-event"), source: z.string(), event: z.string() }),
  /** Fires on the goal's reviewCron as a task of type "goal-review" with Assignment.goalId; skipped when the goal is gone or not active. */
  z.object({ kind: z.literal("goal-check"), goalId: Id }),
]);
export type Trigger = z.infer<typeof Trigger>;

/**
 * routine = trigger + instruction + agent + budget.
 * How a routine maps to work: with `job` set it is a system routine and the scheduler enqueues a job of job.kind
 * (payload = job.payload + { routineId }) for the handler that package registered; no agent turn, no model call
 * unless the handler makes one. Without `job` the scheduler runs the default "routine.run" job, which submits the
 * instruction as a task for agentId (Assignment.routineId and type = taskType) and waits for it durably.
 */
export const Routine = z.object({
  id: Id,
  name: z.string(),
  /** Required unless `job` is set. */
  agentId: Id.optional(),
  trigger: Trigger,
  instruction: z.string(),
  taskType: z.string().optional(),
  job: z.object({ kind: z.string(), payload: z.record(z.string(), z.unknown()).default({}) }).optional(),
  budget: Budget.default({}),
  /** What to do with runs missed while the PC was off/asleep. */
  catchUp: z.enum(["skip", "run-once", "run-all"]).default("run-once"),
  /** Wake the PC from sleep for this routine (Windows wake timers). */
  wakePc: z.boolean().default(false),
  /** A routine that finds nothing says nothing (one line in the daily summary at most). */
  quietWhenNothing: z.boolean().default(true),
  enabled: z.boolean().default(true),
  nextRunAt: Timestamp.optional(),
  lastRunAt: Timestamp.optional(),
  createdAt: Timestamp,
});
export type Routine = z.infer<typeof Routine>;

/**
 * What a routine's work returns (the job result of routine.run and of system routine handlers).
 * nothing: no notification, at most one line in the daily summary. needsYou / important: notify through the Notifier.
 */
export const RoutineResult = z.object({
  nothing: z.boolean().default(false),
  summary: z.string().optional(),
  important: z.boolean().default(false),
  needsYou: z.boolean().default(false),
});
export type RoutineResult = z.infer<typeof RoutineResult>;

/** Durable job. Survives crashes and restarts; a job is claimed with a lease. */
export const Job = z.object({
  id: Id,
  queue: z.string(),
  kind: z.string(),
  payload: z.record(z.string(), z.unknown()),
  status: z.enum(["queued", "running", "waiting", "succeeded", "failed", "cancelled"]),
  attempts: z.number().int().default(0),
  maxAttempts: z.number().int().default(3),
  agentId: Id.optional(),
  routineId: Id.optional(),
  runAt: Timestamp,
  leaseUntil: Timestamp.optional(),
  /** Set while the job is parked on a durable wait (approval, timer, event). */
  waitFor: z.string().optional(),
  /** What the handler returned (RoutineResult for routine work). */
  result: z.unknown().optional(),
  lastError: z.string().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  finishedAt: Timestamp.optional(),
});
export type Job = z.infer<typeof Job>;

/**
 * Job kinds shared across packages. The owning package registers the handler; the composition root registers
 * the system jobs (memory.dream, skills.curate, notifier.summary, security.sweep, computer.check-logins) and their
 * system routines (id systemRoutineId(kind)).
 */
export const JOB_KIND = {
  /** automation: a routine without `job` -> agent task. */
  routineRun: "routine.run",
  /** orchestrator: one task's turns, re-entrant. */
  taskRun: "task.run",
  /** knowledge: payload { watcherId } or { routineId }. */
  knowledgeWatch: "knowledge.watch",
  /** council: payload { changeId }, enqueued by markApplied at measureAt. */
  changeMeasure: "change.measure",
  memoryDream: "memory.dream",
  skillsCurate: "skills.curate",
  summaryFlush: "notifier.summary",
  approvalsSweep: "security.sweep",
  loginsCheck: "computer.check-logins",
} as const;

export const systemRoutineId = (kind: string): string => `rtn_sys_${kind.replace(/[^a-z0-9]+/gi, "_")}`;

/**
 * Durable wait keys for ctl.wait(on) / Scheduler.signal(on). The owner of the thing signals: ApprovalService on
 * decide and expiry (approval:<id>), the orchestrator when a task reaches done/failed/cancelled (task:<id>), the
 * scheduler itself for timers, apps and MCP for app events. Keys are single-use: the first signal resumes the job
 * (or is kept until it parks); repeated signals of the same key are ignored.
 */
export const waitKey = {
  approval: (approvalId: string): string => `approval:${approvalId}`,
  task: (taskId: string): string => `task:${taskId}`,
  timer: (iso: string): string => `timer:${iso}`,
  app: (source: string, event: string): string => `app:${source}:${event}`,
} as const;
