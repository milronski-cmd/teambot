import { z } from "zod";

/** Structured output of the "understand" step (cheap model, or code for subtasks, goal reviews and follow-ups). */
export const Understanding = z.object({
  title: z.string().min(1).max(120),
  type: z.string().min(1).max(60).prefault("general"),
  doneWhen: z.array(z.string()).max(8).prefault([]),
  requiredEvidence: z.array(z.string()).max(8).prefault([]),
  /** Work to hand over (a draft text, a table, a list); merged into doneWhen, never asked as tool evidence. */
  deliverables: z.array(z.string()).max(8).prefault([]),
  /** The assigner asked for this to be done without involving colleagues. */
  workAlone: z.boolean().prefault(false),
  /** Stable keys of things this task will change ("site:example.com/page:/prices"). */
  resources: z.array(z.string().min(3)).max(10).prefault([]),
});
export type Understanding = z.infer<typeof Understanding>;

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

/** What draftAgent asks the model for; the registry fills ids, model, policy and timestamps. */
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
