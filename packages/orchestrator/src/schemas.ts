import { z } from "zod";

/** Structured output of the "understand" step (cheap model). */
export const Understanding = z.object({
  title: z.string().min(1).max(120),
  type: z.string().min(1).max(60).prefault("general"),
  doneWhen: z.array(z.string()).max(8).prefault([]),
  requiredEvidence: z.array(z.string()).max(8).prefault([]),
  /** The assigner asked for this to be done without involving colleagues. */
  workAlone: z.boolean().prefault(false),
  /** Stable keys of things this task will change ("site:example.com/page:/prices"). */
  resources: z.array(z.string().min(3)).max(10).prefault([]),
});
export type Understanding = z.infer<typeof Understanding>;

export const EvidenceDraft = z.object({
  claim: z.string().min(1),
  value: z.string().optional(),
  sourceKind: z.enum(["user", "agent", "tool", "web", "api", "document", "import", "system"]).prefault("agent"),
  ref: z.string().optional(),
  url: z.string().optional(),
  trust: z.enum(["official", "community", "unverified", "own-result"]).prefault("unverified"),
});
export type EvidenceDraft = z.infer<typeof EvidenceDraft>;

export const SubtaskSpec = z.object({
  /** Exactly one owner: an agent slug or id. */
  agent: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().min(1),
  context: z.string().prefault(""),
  type: z.string().optional(),
  doneWhen: z.array(z.string()).prefault([]),
  requiredEvidence: z.array(z.string()).prefault([]),
  claims: z.array(z.string().min(3)).prefault([]),
});
export type SubtaskSpec = z.infer<typeof SubtaskSpec>;

export const WorkOutcome = z.enum(["succeeded", "nothing-needed", "partially", "failed", "needs-decision", "delegate", "ask-user", "stuck"]);
export type WorkOutcome = z.infer<typeof WorkOutcome>;

/** Structured output every task turn ends with (research + plan + own result or delegation). */
export const WorkOutput = z.object({
  outcome: WorkOutcome,
  summary: z.string().prefault(""),
  findings: z.array(z.string()).prefault([]),
  plan: z.array(z.string()).prefault([]),
  evidence: z.array(EvidenceDraft).prefault([]),
  subtasks: z.array(SubtaskSpec).prefault([]),
  question: z.string().optional(),
  followUps: z.array(z.object({ title: z.string(), at: z.string().optional() })).prefault([]),
});
export type WorkOutput = z.infer<typeof WorkOutput>;

export const Verification = z.object({
  verdict: z.enum(["pass", "fail"]),
  missing: z.array(z.string()).prefault([]),
  reason: z.string().prefault(""),
});
export type Verification = z.infer<typeof Verification>;

/** Access a drafted agent may start with; the user widens it when reviewing the draft. */
export const AccessDraft = z.object({
  tools: z.array(z.string()).prefault([]),
  sitesAllowed: z.array(z.string()).prefault([]),
  mayContactAgents: z.array(z.string()).prefault(["*"]),
});
export type AccessDraft = z.infer<typeof AccessDraft>;

/** What draftAgent asks the model for; the registry fills ids, model and timestamps. */
export const AgentDraftOutput = z.object({
  slug: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string().min(1),
  role: z.string().min(1),
  description: z.string().prefault(""),
  instructions: z.string().min(1),
  skills: z.array(z.string()).prefault([]),
  autonomy: z.union([z.literal(0), z.literal(1), z.literal(2)]).prefault(1),
  access: AccessDraft.prefault({}),
  language: z.enum(["nl", "en"]).prefault("nl"),
});
export type AgentDraftOutput = z.infer<typeof AgentDraftOutput>;

export const jsonSchemaOf = (schema: z.ZodType): Record<string, unknown> => {
  const out = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete out.$schema;
  return out;
};
