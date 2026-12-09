/*
 * The tool_search / tool_describe / tool_call bridge follows the design of Hermes Agent
 * tools/deferral.py (MIT License, Copyright (c) 2025 Nous Research).
 */
import {
  allowedInChat,
  callWithApproval,
  CHANGE_PROPOSAL_FIELD,
  ENGINE_BRIDGE_TOOLS,
  newId,
  type ApprovalService,
  type ToolCall,
  type ToolCallContext,
  type ToolDescriptor,
  type ToolResult,
  type ToolSpec,
} from "@teambot/contracts";
import type { LoopVerdict } from "./loop-guard.ts";
import type { Prompts, ToolDoc } from "./prompts.ts";
import { jsonSchemaFor, parseInput, ToolCallInput, ToolDescribeInput, ToolSearchInput } from "./schemas.ts";
import type { ActiveRun, EngineCtx } from "./state.ts";
import { asString, capOutput, errorMessage, isRecord } from "./util.ts";

const BRIDGE = new Set<string>(ENGINE_BRIDGE_TOOLS);

/** What one agent is offered in one step: direct tool specs, plus the deferred tools behind the bridge. */
export interface ToolOffer {
  specs: ToolSpec[];
  /** Every tool the agent may call, direct or deferred. */
  index: Map<string, ToolDescriptor>;
  deferred: ToolDescriptor[];
  docs: Map<string, ToolDoc>;
}

/** One tool call of the model; `id` is the engine's ToolCall id, also used in the transcript. */
export interface ModelToolCall {
  id: string;
  toolId: string;
  input: Record<string, unknown>;
  invalid?: boolean;
}

export interface ToolOutcome {
  /** What goes back to the model. */
  output: unknown;
  isError: boolean;
  loop?: LoopVerdict;
}

/** A chat run (no task) is offered only the tools allowed in a chat (contracts allowedInChat); task work has the rest. */
export function buildToolOffer(ctx: EngineCtx, st: ActiveRun, prompts: Prompts, docs: Map<string, ToolDoc>): ToolOffer {
  const index = new Map<string, ToolDescriptor>();
  const specs: ToolSpec[] = [];
  const deferred: ToolDescriptor[] = [];
  for (const d of ctx.deps.tools.toolsFor(st.agent)) {
    if (BRIDGE.has(d.id) || index.has(d.id) || (!st.task && !allowedInChat(d))) continue;
    index.set(d.id, d);
    if (d.deferred) deferred.push(d);
    else specs.push({ id: d.id, description: d.description, inputSchema: modelSchema(d, docs) });
  }
  if (deferred.length > 0) {
    const listing = prompts.render("tool-listing", { listing: toolListing(deferred, ctx.limits.toolListingMaxChars) });
    const doc = (id: string) => docs.get(id);
    specs.push(
      { id: "tool_search", description: `${doc("tool_search")?.description ?? ""}\n\n${listing}`.trim(), inputSchema: jsonSchemaFor(ToolSearchInput, doc("tool_search")) },
      { id: "tool_describe", description: doc("tool_describe")?.description ?? "", inputSchema: jsonSchemaFor(ToolDescribeInput, doc("tool_describe")) },
      { id: "tool_call", description: doc("tool_call")?.description ?? "", inputSchema: jsonSchemaFor(ToolCallInput, doc("tool_call")) },
    );
  }
  return { specs, index, deferred, docs };
}

function firstSentence(text: string, maxChars = 80): string {
  const line = text.split("\n")[0]?.trim() ?? "";
  const m = /^(.*?[.!?])(\s|$)/.exec(line);
  const s = m?.[1] ?? line;
  return s.length > maxChars ? `${s.slice(0, maxChars - 1)}…` : s;
}

/** Listing for the tool_search description: "- id: first sentence", falling back to ids, then counts per source. */
export function toolListing(tools: ToolDescriptor[], maxChars: number): string {
  const full = tools.map((d) => `- ${d.id}: ${firstSentence(d.description)}`).join("\n");
  if (full.length <= maxChars) return full;
  const ids = tools.map((d) => d.id).join(", ");
  if (ids.length <= maxChars) return ids;
  const sources = new Map<string, number>();
  for (const d of tools) sources.set(d.source, (sources.get(d.source) ?? 0) + 1);
  return [...sources].map(([src, n]) => `- ${src}: ${n} tools`).join("\n");
}

/** Tools that change the outside world get a required changeProposalId field (moved to ToolCall.changeProposalId). */
function modelSchema(d: ToolDescriptor, docs: Map<string, ToolDoc>): Record<string, unknown> {
  if (!d.requiresChangeProposal) return d.inputSchema;
  const schema = structuredClone(d.inputSchema);
  const props = isRecord(schema["properties"]) ? schema["properties"] : {};
  props[CHANGE_PROPOSAL_FIELD] = { type: "string", description: docs.get("changeProposalId-field")?.description ?? "" };
  schema["properties"] = props;
  const required = Array.isArray(schema["required"]) ? (schema["required"] as unknown[]) : [];
  schema["required"] = [...required.filter((r) => r !== CHANGE_PROPOSAL_FIELD), CHANGE_PROPOSAL_FIELD];
  schema["type"] ??= "object";
  return schema;
}

/**
 * Runs `items` in order; consecutive parallel-safe items run together (at most `max` at a time). Once `stopped()`
 * is true the rest get `skipped(item)`. Results keep the order of `items`.
 */
export async function runOrdered<T, R>(
  items: T[],
  opts: { parallelSafe: (t: T) => boolean; max: number; run: (t: T) => Promise<R>; stopped: () => boolean; skipped: (t: T) => R },
): Promise<R[]> {
  const out: R[] = [];
  let i = 0;
  while (i < items.length) {
    const first = items[i] as T;
    if (opts.stopped()) {
      out.push(opts.skipped(first));
      i++;
      continue;
    }
    let j = i + 1;
    if (opts.max > 1 && opts.parallelSafe(first)) {
      while (j < items.length && j - i < opts.max && opts.parallelSafe(items[j] as T)) j++;
    }
    out.push(...(await Promise.all(items.slice(i, j).map((t) => opts.run(t)))));
    i = j;
  }
  return out;
}

const SKIPPED = "Skipped: the run is stopping.";

/**
 * Executes the tool calls of one model step in order. Calls after a run-ending tool (task_report, ask_user), a
 * detected loop or a stop are skipped. Consecutive read-only calls run at the same time.
 */
export async function executeToolCalls(ctx: EngineCtx, st: ActiveRun, offer: ToolOffer, prompts: Prompts, calls: ModelToolCall[]): Promise<ToolOutcome[]> {
  let loop = false;
  return runOrdered(calls, {
    parallelSafe: (c) => isReadOnly(offer, c),
    max: ctx.limits.parallelToolCalls,
    stopped: () => loop || st.end !== undefined || st.signal.aborted,
    skipped: () => ({ output: { error: SKIPPED }, isError: true }),
    run: async (c) => {
      const out = await executeToolCall(ctx, st, offer, prompts, c);
      if (out.loop?.kind === "loop") loop = true;
      return out;
    },
  });
}

function isReadOnly(offer: ToolOffer, call: { toolId: string; invalid?: boolean }): boolean {
  if (call.invalid) return true;
  if (call.toolId === "tool_search" || call.toolId === "tool_describe") return true;
  return offer.index.get(call.toolId)?.action === "read";
}

/** Runs one model tool call: a bridge tool, or a real tool through the ToolGate. */
export async function executeToolCall(ctx: EngineCtx, st: ActiveRun, offer: ToolOffer, prompts: Prompts, call: ModelToolCall): Promise<ToolOutcome> {
  if (call.invalid) {
    return { output: { error: `The arguments for ${call.toolId} were not valid JSON. Send the call again with valid JSON arguments.` }, isError: true };
  }
  if (BRIDGE.has(call.toolId) && offer.deferred.length) {
    try {
      if (call.toolId === "tool_search") return guarded(st, call, bridgeSearch(ctx, st, offer, call.input));
      if (call.toolId === "tool_describe") return guarded(st, call, bridgeDescribe(offer, call.input));
      return await bridgeCall(ctx, st, offer, prompts, call.input);
    } catch (err) {
      return { output: { error: errorMessage(err) }, isError: true };
    }
  }
  return gatedCall(ctx, st, offer.index.get(call.toolId) ?? notOffered(call.toolId), call.input, prompts, call.id);
}

/**
 * A tool the agent was not offered still goes to the ToolGate: the gate refuses it with its reason (unknown tool, no
 * access, never-list, policy "never") and records the attempt in the run trace and the audit log, so a model that
 * calls a forbidden tool anyway (a hallucination or an injected instruction) is visible, not silently dropped.
 */
const notOffered = (toolId: string): GatedTool => ({ id: toolId, requiresChangeProposal: false });

type GatedTool = Pick<ToolDescriptor, "id" | "requiresChangeProposal">;

function guarded(st: ActiveRun, call: { toolId: string; input: Record<string, unknown> }, out: ToolOutcome): ToolOutcome {
  const verdict = st.guard.afterCall(call.toolId, call.input, out.output);
  return verdict.kind === "loop" ? { ...out, loop: verdict } : out;
}

/** tool_search: ToolGate.search per query, limited to the tools this agent may call. */
function bridgeSearch(ctx: EngineCtx, st: ActiveRun, offer: ToolOffer, input: Record<string, unknown>): ToolOutcome {
  const q = parseInput(ToolSearchInput, input, "tool_search");
  const queries = (Array.isArray(q.queries) ? q.queries : [q.queries]).map((s) => s.trim()).filter(Boolean).slice(0, 8);
  const tools: Record<string, { description: string }> = {};
  const results = queries.map((query) => {
    const hits = ctx.deps.tools.search(st.agent, query, q.limit ?? 5).filter((d) => offer.index.has(d.id));
    for (const h of hits) tools[h.id] ??= { description: h.description };
    return { query, matches: hits.map((h) => h.id) };
  });
  return { output: { results, tools, totalAvailable: offer.deferred.length }, isError: false };
}

function bridgeDescribe(offer: ToolOffer, input: Record<string, unknown>): ToolOutcome {
  const q = parseInput(ToolDescribeInput, input, "tool_describe");
  const names = [...new Set(Array.isArray(q.names) ? q.names : [q.names])].slice(0, 10);
  const tools: Record<string, { description: string; inputSchema: Record<string, unknown> }> = {};
  const unknown: string[] = [];
  for (const name of names) {
    const d = offer.index.get(name);
    if (d) tools[name] = { description: d.description, inputSchema: modelSchema(d, offer.docs) };
    else unknown.push(name);
  }
  return { output: { tools, ...(unknown.length ? { unknown } : {}) }, isError: false };
}

/** tool_call: a batch of real calls, each through the ToolGate; results carry each call's id (for evidence). */
async function bridgeCall(ctx: EngineCtx, st: ActiveRun, offer: ToolOffer, prompts: Prompts, input: Record<string, unknown>): Promise<ToolOutcome> {
  const q = parseInput(ToolCallInput, input, "tool_call");
  const calls = q.calls.map((c) => ({ id: newId("tcl"), toolId: c.name, input: c.arguments ?? {} }));
  let loop: LoopVerdict | undefined;
  const outs = await runOrdered(calls, {
    parallelSafe: (c) => isReadOnly(offer, c),
    max: ctx.limits.parallelToolCalls,
    stopped: () => loop?.kind === "loop" || st.end !== undefined || st.signal.aborted,
    skipped: (c) => ({ name: c.toolId, ok: false, error: SKIPPED, isError: true }),
    run: async (c) => {
      if (BRIDGE.has(c.toolId)) return { name: c.toolId, ok: false, error: `${c.toolId} cannot be called through tool_call.`, isError: true };
      const out = await gatedCall(ctx, st, offer.index.get(c.toolId) ?? notOffered(c.toolId), c.input, prompts, c.id);
      if (out.loop && out.loop.kind !== "ok" && loop?.kind !== "loop") loop = out.loop;
      return { name: c.toolId, callId: c.id, ok: !out.isError, ...(out.isError ? { error: out.output } : { output: out.output }), isError: out.isError };
    },
  });
  const results = outs.map(({ isError: _ignored, ...r }) => r);
  const allFailed = outs.length === 1 && outs[0]?.isError === true;
  return { output: { results }, isError: allFailed, ...(loop ? { loop } : {}) };
}

class ApprovalWaitError extends Error {
  readonly approvalId: string;
  constructor(approvalId: string, cause: unknown) {
    super(errorMessage(cause), { cause });
    this.name = "ApprovalWaitError";
    this.approvalId = approvalId;
  }
}

/**
 * One real tool call through the ToolGate (which traces it, checks the change proposal and marks it applied):
 * approval wait through callWithApproval (the run shows waiting-approval meanwhile) and loop detection.
 */
async function gatedCall(ctx: EngineCtx, st: ActiveRun, desc: GatedTool, rawInput: Record<string, unknown>, prompts: Prompts, callId: string): Promise<ToolOutcome> {
  const { limits } = ctx;
  const input = { ...rawInput };
  let changeProposalId: string | undefined;
  if (desc.requiresChangeProposal) {
    const ref = asString(input[CHANGE_PROPOSAL_FIELD]);
    changeProposalId = ref && ref.length >= 3 ? ref : undefined;
    delete input[CHANGE_PROPOSAL_FIELD];
  }

  const pre = st.guard.beforeCall(desc.id, input);
  if (pre.kind === "loop") {
    return { output: { error: `Stopped: ${desc.id} was called ${pre.count} times with the same input.` }, isError: true, loop: pre };
  }

  st.toolCalls++;
  const call: ToolCall = {
    id: callId,
    runId: st.run.id,
    agentId: st.agent.id,
    ...(st.task ? { taskId: st.task.id } : {}),
    toolId: desc.id,
    input,
    ...(changeProposalId ? { changeProposalId } : {}),
    at: ctx.nowIso(),
  };
  const gateCtx: ToolCallContext = { agent: st.agent, runId: st.run.id, ...(st.task ? { taskId: st.task.id } : { chat: true }), signal: st.signal };
  const result = await callGate(ctx, st, call, gateCtx);

  const modelOutput = result.ok
    ? capOutput(result.output, limits.maxToolResultChars)
    : { error: result.error ?? "Tool call failed", gate: result.gate, ...(result.output !== undefined ? { detail: capOutput(result.output, 4000) } : {}) };
  const verdict = st.guard.afterCall(desc.id, input, result.ok ? result.output : { error: result.error, gate: result.gate });
  if (verdict.kind === "warn") {
    const note = prompts.render("loop-warning", { count: verdict.count });
    return { output: typeof modelOutput === "string" ? `${modelOutput}\n\n${note}` : { result: modelOutput, note }, isError: !result.ok, loop: verdict };
  }
  return { output: modelOutput, isError: !result.ok, ...(verdict.kind === "loop" ? { loop: verdict } : {}) };
}

async function callGate(ctx: EngineCtx, st: ActiveRun, call: ToolCall, gateCtx: ToolCallContext): Promise<ToolResult> {
  const { tools, approvals } = ctx.deps;
  const fail = (gate: ToolResult["gate"], error: string): ToolResult => ({ callId: call.id, ok: false, error, gate, durationMs: 0, costUsd: 0 });
  try {
    if (!approvals) {
      const res = await tools.call(call, gateCtx);
      return res.gate === "pending-approval" ? fail("pending-approval", "This call needs approval, but no approval service is available.") : res;
    }
    const waiter: Pick<ApprovalService, "waitFor"> = {
      waitFor: (id, signal) =>
        ctx.waitingFor(st, id, () =>
          approvals.waitFor(id, signal).catch((err: unknown) => {
            if (st.signal.aborted) throw err;
            throw new ApprovalWaitError(id, err);
          }),
        ),
    };
    return await callWithApproval(tools, waiter, call, gateCtx);
  } catch (err) {
    if (st.signal.aborted) throw err;
    if (err instanceof ApprovalWaitError) return fail("denied", `Approval ${err.approvalId} could not be resolved: ${err.message}`);
    return fail("allowed", errorMessage(err));
  }
}
