import { z } from "zod";
import { Id, Provenance, Timestamp } from "./common.ts";

export const Kpi = z.object({
  id: Id,
  name: z.string(),
  unit: z.string().default(""),
  target: z.number(),
  direction: z.enum(["up", "down"]).default("up"),
  current: z.number().optional(),
  baseline: z.number().optional(),
  /** How it is measured, e.g. "gsc:clicks site=warmtepompkopen.nl 28d". */
  measure: z.string(),
  measuredAt: Timestamp.optional(),
  source: Provenance.optional(),
});
export type Kpi = z.infer<typeof Kpi>;

/** A standing goal with measurable KPIs; the owner turns it into routines and tasks. */
export const Goal = z.object({
  id: Id,
  title: z.string(),
  description: z.string().default(""),
  ownerAgentId: Id.optional(),
  teamId: Id.optional(),
  kpis: z.array(Kpi).default([]),
  status: z.enum(["active", "paused", "achieved", "dropped"]).default("active"),
  /** How often progress is checked (cron expression). */
  reviewCron: z.string().default("0 8 * * 1"),
  milestones: z.array(z.object({ title: z.string(), due: Timestamp.optional(), done: z.boolean().default(false) })).default([]),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Goal = z.infer<typeof Goal>;

export const KpiReading = z.object({
  goalId: Id,
  kpiId: Id,
  value: z.number(),
  at: Timestamp,
  source: Provenance,
});
export type KpiReading = z.infer<typeof KpiReading>;
