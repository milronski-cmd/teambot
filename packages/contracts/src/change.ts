import { z } from "zod";
import { Evidence, Id, Timestamp } from "./common.ts";

/**
 * "Slim, niet druk": every change to the outside world is an experiment with a reason,
 * evidence, expected effect and a measurement date. Without those it does not pass the tool gate.
 */

/** A stable key for the thing being changed, e.g. "site:warmtepompkopen.nl/page:/kopen" or "gbp:listing-123". */
export const ResourceKey = z.string().min(3);

export const ChangeKind = z.enum([
  "page-content",
  "page-meta",
  "site-structure",
  "ads",
  "pricing",
  "email-campaign",
  "settings",
  "code",
  "other",
]);
export type ChangeKind = z.infer<typeof ChangeKind>;

export const ChangeProposal = z.object({
  resource: ResourceKey,
  kind: ChangeKind,
  problem: z.string().min(10),
  evidence: z.array(Evidence).min(1),
  expectedEffect: z.string().min(5),
  /** KPI expression used to judge the change, e.g. "gsc:ctr page=/kopen 28d". */
  metric: z.string(),
  measureAfterDays: z.number().int().positive(),
  rollbackPlan: z.string(),
});
export type ChangeProposal = z.infer<typeof ChangeProposal>;

export const ChangeRecord = ChangeProposal.extend({
  id: Id,
  agentId: Id,
  taskId: Id.optional(),
  status: z.enum(["proposed", "rejected", "applied", "measuring", "kept", "reverted"]),
  rejectionReason: z.string().optional(),
  baseline: z.number().optional(),
  result: z.number().optional(),
  verdict: z.enum(["improved", "no-effect", "worse", "inconclusive"]).optional(),
  appliedAt: Timestamp.optional(),
  measureAt: Timestamp.optional(),
  /** No new change of the same kind on the same resource before this, unless there is new data. */
  cooldownUntil: Timestamp.optional(),
  lesson: z.string().optional(),
  createdAt: Timestamp,
});
export type ChangeRecord = z.infer<typeof ChangeRecord>;

/** Default minimum rest period per change kind, in days. Configurable. */
export const DEFAULT_COOLDOWN_DAYS: Record<ChangeKind, number> = {
  "page-content": 35,
  "page-meta": 28,
  "site-structure": 60,
  ads: 7,
  pricing: 30,
  "email-campaign": 14,
  settings: 14,
  code: 0,
  other: 14,
};
