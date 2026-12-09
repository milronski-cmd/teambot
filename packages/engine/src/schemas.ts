import { z } from "zod";
import { TaskOutcome, Trust, type Evidence, type RecordedCall } from "@teambot/contracts";
import type { ToolDoc } from "./prompts.ts";

/** Evidence as the model writes it; turned into contract Evidence by toEvidence. */
export const EvidenceInput = z.object({
  claim: z.string().min(1),
  value: z.string().optional(),
  /** The callId of the tool call that produced the data, a URL, or another reference (file, document). */
  source: z.string().min(1),
  sourceKind: z.enum(["tool", "web", "document", "user", "agent"]).optional(),
  trust: Trust.optional(),
});
export type EvidenceInput = z.infer<typeof EvidenceInput>;

/**
 * Contract Evidence from model input. A source that is a recorded tool call of this run or task becomes tool
 * evidence stamped with that call's time; tool evidence the gate never saw is downgraded to kind "agent".
 * Agents never set the time of evidence themselves.
 */
export function toEvidence(e: EvidenceInput, lookupCall: (callId: string) => RecordedCall | undefined, nowIso: string): Evidence {
  const base = { claim: e.claim, ...(e.value !== undefined ? { value: e.value } : {}), trust: e.trust ?? "unverified" };
  const call = lookupCall(e.source);
  if (call) return { ...base, source: { kind: "tool", ref: call.id, title: call.toolId, at: call.at } };
  if (/^https?:\/\//i.test(e.source)) {
    const kind = e.sourceKind === "document" ? "document" : "web";
    return { ...base, source: { kind, url: e.source, at: nowIso } };
  }
  const kind = e.sourceKind === "user" || e.sourceKind === "document" ? e.sourceKind : "agent";
  return { ...base, source: { kind, ref: e.source, at: nowIso } };
}

export const SubtaskInput = z.object({
  agent: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().min(1),
  context: z.string().optional(),
  type: z.string().optional(),
  doneWhen: z.array(z.string()).optional(),
  requiredEvidence: z.array(z.string()).optional(),
  claims: z.array(z.string().min(3)).optional(),
});

/** The agent-writable part of RunReport. */
export const TaskReportInput = z.object({
  outcome: z.enum([...TaskOutcome.options, "delegate", "stuck"]),
  summary: z.string().min(1),
  evidence: z.array(EvidenceInput).optional(),
  findings: z.array(z.string()).optional(),
  plan: z.array(z.string()).optional(),
  subtasks: z.array(SubtaskInput).optional(),
  followUps: z.array(z.object({ title: z.string().min(1), at: z.string().optional() })).optional(),
});
export type TaskReportInput = z.infer<typeof TaskReportInput>;

export const AskUserInput = z.object({
  question: z.string().min(3),
  options: z.array(z.string()).optional(),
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
