import { z } from "zod";
import { Budget, Id, Timestamp } from "./common.ts";

export const Trigger = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("cron"), expr: z.string(), tz: z.string().default("Europe/Amsterdam") }),
  z.object({ kind: z.literal("interval"), everyMinutes: z.number().int().positive() }),
  z.object({ kind: z.literal("once"), at: Timestamp }),
  z.object({ kind: z.literal("webhook"), path: z.string() }),
  z.object({ kind: z.literal("feed"), url: z.string() }),
  z.object({ kind: z.literal("page-change"), url: z.string(), selector: z.string().optional() }),
  z.object({ kind: z.literal("folder"), path: z.string() }),
  z.object({ kind: z.literal("email"), filter: z.string() }),
  z.object({ kind: z.literal("app-event"), source: z.string(), event: z.string() }),
  z.object({ kind: z.literal("goal-check"), goalId: Id }),
]);
export type Trigger = z.infer<typeof Trigger>;

/** routine = trigger + instruction + agent + budget */
export const Routine = z.object({
  id: Id,
  name: z.string(),
  agentId: Id,
  trigger: Trigger,
  instruction: z.string(),
  taskType: z.string().optional(),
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

/** Durable job. Survives crashes and restarts; a job is claimed with a lease. */
export const Job = z.object({
  id: Id,
  queue: z.string(),
  kind: z.string(),
  payload: z.record(z.string(), z.unknown()),
  status: z.enum(["queued", "running", "waiting", "succeeded", "failed", "cancelled"]),
  attempts: z.number().int().default(0),
  maxAttempts: z.number().int().default(3),
  runAt: Timestamp,
  leaseUntil: Timestamp.optional(),
  /** Set while the job is parked on a durable wait (approval, timer, event). */
  waitFor: z.string().optional(),
  lastError: z.string().optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Job = z.infer<typeof Job>;
