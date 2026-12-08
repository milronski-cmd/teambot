import { z } from "zod";
import { ChangeKind, MemoryKind, nowIso, TaskOutcome, Trust, type Evidence } from "@teambot/contracts";
import type { ToolDoc } from "./prompts.ts";

/** Evidence as the model writes it; turned into contract Evidence by toEvidence. */
export const EvidenceInput = z.object({
  claim: z.string().min(1),
  value: z.string().optional(),
  source: z.string().min(1),
  sourceKind: z.enum(["user", "agent", "tool", "web", "api", "document"]).optional(),
  trust: Trust.optional(),
});
export type EvidenceInput = z.infer<typeof EvidenceInput>;

export function toEvidence(e: EvidenceInput): Evidence {
  const isUrl = /^https?:\/\//i.test(e.source);
  return {
    claim: e.claim,
    ...(e.value !== undefined ? { value: e.value } : {}),
    source: { kind: e.sourceKind ?? (isUrl ? "web" : "tool"), ...(isUrl ? { url: e.source } : { ref: e.source }), at: nowIso() },
    trust: e.trust ?? "unverified",
  };
}

export const SkillLoadInput = z.object({ skillId: z.string().min(1) });
export const SkillFeedbackInput = z.object({
  skillId: z.string().min(1),
  verdict: z.enum(["worked", "did-not-work", "outdated", "bad"]),
  reason: z.string().min(3),
});
export const MemorySearchInput = z.object({
  query: z.string().min(1),
  kinds: z.array(MemoryKind).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});
export const MemoryWriteInput = z.object({
  content: z.string().min(3),
  kind: MemoryKind,
  title: z.string().optional(),
  scope: z.enum(["private", "team", "global"]).optional(),
  tags: z.array(z.string()).optional(),
  confidence: z.number().min(0).max(1).optional(),
});
export const TaskReportInput = z.object({
  outcome: TaskOutcome,
  summary: z.string().min(1),
  evidence: z.array(EvidenceInput).optional(),
  followUps: z.array(z.object({ title: z.string().min(1), at: z.string().optional() })).optional(),
});
export const AskUserInput = z.object({
  question: z.string().min(3),
  options: z.array(z.string()).optional(),
});
export const DelegateInput = z.object({
  to: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().min(1),
  doneWhen: z.array(z.string()).optional(),
  type: z.string().optional(),
  priority: z.enum(["low", "normal", "high", "important"]).optional(),
  wait: z.boolean().optional(),
});
export const ChangeProposeInput = z.object({
  resource: z.string().min(3),
  kind: ChangeKind,
  problem: z.string().min(10),
  evidence: z.array(EvidenceInput).min(1),
  expectedEffect: z.string().min(5),
  metric: z.string().min(1),
  measureAfterDays: z.number().int().positive(),
  rollbackPlan: z.string().min(1),
});
export const ToolSearchInput = z.object({
  queries: z.union([z.string(), z.array(z.string())]),
  limit: z.number().int().min(1).max(20).optional(),
});
export const ToolDescribeInput = z.object({
  names: z.union([z.string(), z.array(z.string())]),
});
export const ToolCallInput = z.object({
  calls: z.array(z.object({ name: z.string().min(1), arguments: z.record(z.string(), z.unknown()).optional() })).min(1).max(10),
});

/** JSON Schema of a tool input for the model, with parameter descriptions from tools.md. */
export function jsonSchemaFor(schema: z.ZodType, doc: ToolDoc | undefined): Record<string, unknown> {
  const js = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  delete js["$schema"];
  const props = js["properties"];
  if (doc && props && typeof props === "object") {
    for (const [name, text] of Object.entries(doc.params)) {
      const p = (props as Record<string, Record<string, unknown>>)[name];
      if (p) p["description"] = text;
    }
  }
  return js;
}

/** Models often send evidence values as numbers; the schema asks for strings. */
function normalizeEvidenceValues(input: unknown): unknown {
  if (!input || typeof input !== "object" || !Array.isArray((input as Record<string, unknown>)["evidence"])) return input;
  const evidence = ((input as Record<string, unknown>)["evidence"] as unknown[]).map((e) =>
    e && typeof e === "object" && typeof (e as Record<string, unknown>)["value"] === "number" ? { ...e, value: String((e as Record<string, unknown>)["value"]) } : e,
  );
  return { ...input, evidence };
}

export function parseInput<T>(schema: z.ZodType<T>, input: unknown, toolId: string): T {
  const res = schema.safeParse(normalizeEvidenceValues(input));
  if (!res.success) throw new Error(`Invalid input for ${toolId}: ${z.prettifyError(res.error)}`);
  return res.data;
}
