import { z } from "zod";
import { Evidence, Id, Timestamp } from "./common.ts";

/**
 * "Slim, niet druk": every change to the outside world is an experiment with a reason,
 * evidence, expected effect and a measurement date. Without those it does not pass the tool gate.
 *
 * Flow: change_propose → ChangeLedger.propose (rejected without evidence, during cooldown or when not needed)
 * → the agent calls a requiresChangeProposal tool with changeProposalId → ToolGate asks ChangeLedger.authorize
 * → after a successful call the gate calls markApplied → a "change.measure" job runs at measureAt → the value comes
 * from the measure hook (a KPI reading for the same metric) or from a "change-measure" task in which the owning
 * agent calls change_evaluate → evaluate() keeps or reverts (rollback task), stores the lesson in memory and
 * publishes change.measured.
 */

/**
 * A stable key for the thing being changed, e.g. "site:warmtepompkopen.nl/page:/kopen" or "gbp:listing-123". Agents
 * write keys freely; the ledger and the orchestrator store and compare them as normalizeResourceKey() gives them.
 */
export const ResourceKey = z.string().min(3);

/**
 * The one form of a resource key, so cooldowns, history and claims match however an agent wrote it. Site keys become
 * "site:<host>" (the whole site) or "site:<host>/page:<path>": scheme, "www." and a trailing dot of the host dropped and
 * the host lowercased; the path with one leading "/", without a trailing "/" (the home page stays "/"), without query,
 * fragment or a field suffix such as ":title" or ":meta-description" (the change kind says what changes). Other keys
 * keep their text, with the scheme lowercased: "gbp:listing-123", "file:C:/report.xlsx".
 */
export function normalizeResourceKey(key: string): string {
  const raw = key.trim();
  const colon = raw.indexOf(":");
  if (colon <= 0) return raw;
  const scheme = raw.slice(0, colon).toLowerCase();
  const rest = raw.slice(colon + 1).trim();
  if (scheme !== "site") return `${scheme}:${rest}`;
  const url = rest.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
  const slash = url.indexOf("/");
  const host = (slash < 0 ? url : url.slice(0, slash)).toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  if (slash < 0) return `site:${host}`;
  let path = url.slice(slash).replace(/^\/page:/i, "");
  path = (path.split(/[?#]/)[0] ?? "").replace(/\/?:[a-z][a-z0-9_-]*$/i, "/");
  path = `/${path}`.replace(/\/{2,}/g, "/");
  if (path.length > 1) path = path.replace(/\/+$/, "");
  return `site:${host}/page:${path}`;
}

/** A resource key as a person reads it: "site:example.nl/page:/kopen" becomes "example.nl/kopen". */
export function resourceLabel(key: string): string {
  return normalizeResourceKey(key).replace(/^site:/, "").replace(/\/page:/, "");
}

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
  /** KPI expression used to judge the change, e.g. "gsc:ctr page=/kopen 28d". Same syntax as Kpi.measure. */
  metric: z.string(),
  /** Whether a higher metric value is better. When absent the ledger infers it from the metric name. */
  metricDirection: z.enum(["up", "down"]).optional(),
  /** Current metric value (should also appear in the evidence). Without it the verdict can only be "inconclusive". */
  baseline: z.number().optional(),
  measureAfterDays: z.number().int().positive(),
  rollbackPlan: z.string(),
  /** Council decision this change carries out, when there was one. */
  decisionId: Id.optional(),
});
export type ChangeProposal = z.infer<typeof ChangeProposal>;

/** Why a proposal was rejected; the dashboard breaks the anti-busy metric down by it. */
export const ChangeRejection = z.enum(["invalid", "missing-evidence", "cooldown", "not-needed"]);
export type ChangeRejection = z.infer<typeof ChangeRejection>;

/** Rejected records keep what the agent sent, so the strict proposal rules are relaxed here. */
export const ChangeRecord = ChangeProposal.extend({
  problem: z.string(),
  evidence: z.array(Evidence).default([]),
  expectedEffect: z.string(),
  id: Id,
  agentId: Id,
  taskId: Id.optional(),
  status: z.enum(["proposed", "rejected", "applied", "measuring", "kept", "reverted"]),
  rejectionReason: z.string().optional(),
  rejectionCode: ChangeRejection.optional(),
  /** The critic's view of whether the change is needed at all. */
  necessity: z.enum(["needed", "questionable", "not-needed"]).optional(),
  /** The critic's reason for `necessity`, in its own words (shown with the approval of the change). */
  necessityReason: z.string().optional(),
  result: z.number().optional(),
  verdict: z.enum(["improved", "no-effect", "worse", "inconclusive"]).optional(),
  appliedAt: Timestamp.optional(),
  measureAt: Timestamp.optional(),
  measuredAt: Timestamp.optional(),
  /** No new change of the same kind on the same resource before this, unless there is new data. */
  cooldownUntil: Timestamp.optional(),
  /** Task created to carry out the rollbackPlan; "reverted" means it was created, the task shows whether it ran. */
  rollbackTaskId: Id.optional(),
  lesson: z.string().optional(),
  createdAt: Timestamp,
});
export type ChangeRecord = z.infer<typeof ChangeRecord>;

/** The anti-busy metric for the dashboard: how often agents tried to change something that did not need it. */
export const ChangeLedgerStats = z.object({
  proposed: z.number().int(),
  rejected: z.number().int(),
  rejectedBy: z.partialRecord(ChangeRejection, z.number().int()).default({}),
  applied: z.number().int(),
  kept: z.number().int(),
  reverted: z.number().int(),
  verdicts: z.partialRecord(z.enum(["improved", "no-effect", "worse", "inconclusive"]), z.number().int()).default({}),
  /** Share of proposals rejected as not needed or during cooldown, plus applied changes without effect. Must go down. */
  busyRate: z.number().min(0).max(1).nullable(),
});
export type ChangeLedgerStats = z.infer<typeof ChangeLedgerStats>;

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
