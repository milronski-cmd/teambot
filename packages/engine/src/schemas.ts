import { z } from "zod";
import { TaskOutcome, Trust, type Evidence, type RecordedCall } from "@teambot/contracts";
import type { ToolDoc } from "./prompts.ts";

const SourceKind = z.enum(["tool", "api", "web", "document", "user", "agent"]);

/**
 * Evidence as the model writes it; turned into contract Evidence by toEvidence. `source` is either a plain reference
 * or the object form the council's tools (change_propose, council_deliberate) take, so evidence can be cited the
 * same way in every platform tool.
 */
export const EvidenceInput = z.object({
  claim: z.string().min(1),
  value: z.union([z.string(), z.number()]).optional(),
  /** The callId of the tool call that produced the data, a URL, another reference (file, document), or {kind, ref, title, url}. */
  source: z.union([
    z.string().min(1),
    z.object({ kind: SourceKind, ref: z.string().optional(), title: z.string().optional(), url: z.string().optional() }),
  ]),
  sourceKind: SourceKind.optional(),
  trust: Trust.optional(),
});
export type EvidenceInput = z.infer<typeof EvidenceInput>;

/**
 * Contract Evidence from model input. A source that is a successful recorded tool call of this run or task becomes
 * tool evidence stamped with that call's time; tool evidence the gate never saw (or that failed) is downgraded to
 * kind "agent". Agents never set the time of evidence themselves.
 */
export function toEvidence(e: EvidenceInput, lookupCall: (callId: string) => RecordedCall | undefined, nowIso: string): Evidence {
  const base = { claim: e.claim, ...(e.value !== undefined ? { value: String(e.value) } : {}) };
  const trust = e.trust ?? "unverified";
  const obj = typeof e.source === "string" ? undefined : e.source;
  const ref = obj ? obj.ref : (e.source as string);
  const call = ref ? lookupCall(ref) : undefined;
  if (call?.ok) return { ...base, trust, source: { kind: "tool", ref: call.id, title: obj?.title ?? call.toolId, at: call.at } };
  if (obj) {
    const rest = { ...(obj.ref ? { ref: obj.ref } : {}), ...(obj.title ? { title: obj.title } : {}), ...(obj.url ? { url: obj.url } : {}), at: nowIso };
    // The council's rule (verifyEvidence): "tool" without a successful gated call is the agent's own claim.
    if (obj.kind === "tool") return { ...base, trust: "unverified", source: { kind: "agent", ...rest } };
    return { ...base, trust, source: { kind: obj.kind, ...rest } };
  }
  const text = e.source as string;
  if (/^https?:\/\//i.test(text)) {
    const kind = e.sourceKind === "document" ? "document" : "web";
    return { ...base, trust, source: { kind, url: text, at: nowIso } };
  }
  const kind = e.sourceKind === "user" || e.sourceKind === "document" ? e.sourceKind : "agent";
  return { ...base, trust, source: { kind, ref: text, at: nowIso } };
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
