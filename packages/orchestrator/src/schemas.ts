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
  /** Checks that can only happen after the task ends (an effect weeks after a change); never done-when conditions. */
  later: z.array(z.string()).max(8).prefault([]),
});
export type Understanding = z.infer<typeof Understanding>;

export const AnyObject = z.record(z.string(), z.unknown());

const LIMITS = { title: 120, type: 60, doneWhen: 8, requiredEvidence: 8, deliverables: 8, resources: 10, later: 8 } as const;

/**
 * A model's Understanding cut to the schema's sizes (title, list lengths, empty or non-text entries), so one field over a
 * limit does not void the rest of the answer.
 */
export function cutToSize(raw: unknown): unknown {
  const parsed = AnyObject.safeParse(raw);
  if (!parsed.success) return raw;
  const o: Record<string, unknown> = { ...parsed.data };
  for (const key of ["title", "type"] as const) if (typeof o[key] === "string") o[key] = (o[key] as string).trim().slice(0, LIMITS[key]);
  for (const key of ["doneWhen", "requiredEvidence", "deliverables", "resources", "later"] as const) {
    const list = o[key];
    if (!Array.isArray(list)) continue;
    o[key] = list.filter((x): x is string => typeof x === "string" && x.trim().length >= (key === "resources" ? 3 : 1)).slice(0, LIMITS[key]);
  }
  return o;
}

/** A JSON schema without maxItems/maxLength, for an answer that cutToSize() trims in code. */
export function withoutLimits(schema: Record<string, unknown>): Record<string, unknown> {
  const strip = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(strip);
    if (!v || typeof v !== "object") return v;
    return Object.fromEntries(Object.entries(v).filter(([k]) => k !== "maxItems" && k !== "maxLength").map(([k, x]) => [k, strip(x)]));
  };
  return strip(schema) as Record<string, unknown>;
}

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
