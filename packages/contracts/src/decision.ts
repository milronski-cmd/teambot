import { z } from "zod";
import { Confidence, Evidence, Id, Timestamp } from "./common.ts";

/**
 * Decision council: for decisions that touch money, reputation, strategy or anything public.
 * research first (data tools are mandatory) -> proposal with evidence -> critic on a different
 * model/provider -> decision. The council may (and should) contradict the user when data says so.
 */
export const DecisionKind = z.enum(["money", "reputation", "strategy", "public", "irreversible", "other"]);
export type DecisionKind = z.infer<typeof DecisionKind>;

export const Option = z.object({
  title: z.string(),
  description: z.string(),
  pros: z.array(z.string()).default([]),
  cons: z.array(z.string()).default([]),
  evidence: z.array(Evidence).default([]),
  /** This option is the user's own idea (contradictsUser is decided on this flag, not on text matching). */
  isUserIdea: z.boolean().default(false),
});
export type Option = z.infer<typeof Option>;

export const Proposal = z.object({
  id: Id,
  taskId: Id.optional(),
  agentId: Id,
  kind: DecisionKind,
  question: z.string(),
  /** The user's own idea, if any, evaluated like every other option. */
  userIdea: z.string().optional(),
  recommendation: z.string(),
  /** Index into options of the recommended one; absent when doing nothing is recommended. */
  recommendedOptionIndex: z.number().int().nonnegative().optional(),
  options: z.array(Option).min(1),
  /** Doing nothing must always be considered explicitly. */
  doNothing: z.object({ assessment: z.string(), isBest: z.boolean() }),
  evidence: z.array(Evidence).default([]),
  assumptions: z.array(z.string()).default([]),
  confidence: Confidence,
  /** "too little data" is an honest, valid answer. */
  dataGaps: z.array(z.string()).default([]),
  createdAt: Timestamp,
});
export type Proposal = z.infer<typeof Proposal>;

export const Critique = z.object({
  proposalId: Id,
  criticModel: z.string(),
  strongestCounterArgument: z.string(),
  flawedPremises: z.array(z.string()).default([]),
  missingData: z.array(z.string()).default([]),
  /** Is this needed at all, and is doing nothing better? */
  necessity: z.enum(["needed", "questionable", "not-needed"]),
  verdict: z.enum(["agree", "disagree", "needs-data"]),
  notes: z.string().default(""),
  createdAt: Timestamp,
});
export type Critique = z.infer<typeof Critique>;

/**
 * needs-data: the proposal had no evidence from a data source, or the critic asked for data first.
 * A decision that needs the user's approval has an Approval (kind "decision", payload { decisionId });
 * deciding that approval decides the decision. There is no separate decide-decision route.
 */
export const Decision = z.object({
  id: Id,
  proposalId: Id,
  final: z.string(),
  /** Set when the advice contradicts what the user asked for; shown prominently. */
  contradictsUser: z.boolean().default(false),
  dissent: z.string().optional(),
  /** Visible caveats, e.g. "critic ran on the same provider" or "critic unavailable". */
  warnings: z.array(z.string()).default([]),
  needsUserApproval: z.boolean(),
  approvalId: Id.optional(),
  status: z.enum(["proposed", "needs-data", "approved", "rejected", "executed"]).default("proposed"),
  decidedBy: z.union([z.literal("user"), z.literal("council")]).optional(),
  createdAt: Timestamp,
});
export type Decision = z.infer<typeof Decision>;

/** One complete council record (GET /decisions). */
export const DecisionRecord = z.object({ decision: Decision, proposal: Proposal, critique: Critique });
export type DecisionRecord = z.infer<typeof DecisionRecord>;
