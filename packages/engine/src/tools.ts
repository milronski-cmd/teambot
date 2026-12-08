/*
 * The tool_search / tool_describe / tool_call bridge follows the design of Hermes Agent
 * tools/deferral.py (MIT License, Copyright (c) 2025 Nous Research).
 */
import { newId, nowIso, type ToolCall, type ToolDescriptor, type ToolResult, type ToolSpec } from "@teambot/contracts";
import type { LoopVerdict } from "./loop-guard.ts";
import type { Prompts, ToolDoc } from "./prompts.ts";
import { jsonSchemaFor, parseInput, ToolCallInput, ToolDescribeInput, ToolSearchInput } from "./schemas.ts";
import type { ActiveRun, EngineCtx } from "./state.ts";
import { buildCatalog, catalogListing, searchCatalog, type CatalogEntry } from "./tool-search.ts";
import { asString, capOutput, errorMessage, isRecord } from "./util.ts";

export const BRIDGE_TOOL_IDS = new Set(["tool_search", "tool_describe", "tool_call"]);
const CHANGE_PROPOSAL_FIELD = "changeProposalId";

/** What one agent is offered in one step: direct tool specs, plus the deferred catalog behind the bridge. */
export interface ToolOffer {
  specs: ToolSpec[];
  /** Every tool the agent may call, direct or deferred. */
  index: Map<string, ToolDescriptor>;
  catalog: CatalogEntry[];
  docs: Map<string, ToolDoc>;
}

export function buildToolOffer(ctx: EngineCtx, st: ActiveRun, prompts: Prompts, docs: Map<string, ToolDoc>): ToolOffer {
  const index = new Map<string, ToolDescriptor>();
  const specs: ToolSpec[] = [];
  const deferred: ToolDescriptor[] = [];
  for (const d of ctx.deps.tools.toolsFor(st.agent)) {
    if (BRIDGE_TOOL_IDS.has(d.id) || index.has(d.id)) continue;
    index.set(d.id, d);
    if (d.deferred) deferred.push(d);
    else specs.push({ id: d.id, description: d.description, inputSchema: modelSchema(d, docs) });
  }
  const catalog = buildCatalog(deferred);
  if (catalog.length > 0) {
    const listing = prompts.render("tool-listing", { listing: catalogListing(catalog, ctx.limits.toolListingMaxChars) });
    const search = docs.get("tool_search");
    specs.push(
      { id: "tool_search", description: `${search?.description ?? ""}\n\n${listing}`.trim(), inputSchema: jsonSchemaFor(ToolSearchInput, search) },
      { id: "tool_describe", description: docs.get("tool_describe")?.description ?? "", inputSchema: jsonSchemaFor(ToolDescribeInput, docs.get("tool_describe")) },
      { id: "tool_call", description: docs.get("tool_call")?.description ?? "", inputSchema: jsonSchemaFor(ToolCallInput, docs.get("tool_call")) },
    );
  }
  return { specs, index, catalog, docs };
}

/** Tools that change the outside world get a required changeProposalId field. */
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

export interface ToolOutcome {
  /** What goes back to the model. */
  output: unknown;
  isError: boolean;
  loop?: LoopVerdict;
}

/** Runs one model tool call: a bridge tool, or a real tool through the ToolGate. */
export async function executeToolCall(
  ctx: EngineCtx,
  st: ActiveRun,
  offer: ToolOffer,
  prompts: Prompts,
  call: { callId: string; toolId: string; input: Record<string, unknown> },
): Promise<ToolOutcome> {
  try {
    switch (call.toolId) {
      case "tool_search":
        if (offer.catalog.length) return guarded(st, call, bridgeSearch(ctx, st, offer, call));
        break;
      case "tool_describe":
        if (offer.catalog.length) return guarded(st, call, bridgeDescribe(ctx, st, offer, call));
        break;
      case "tool_call":
        if (offer.catalog.length) return await bridgeCall(ctx, st, offer, prompts, call);
        break;
    }
  } catch (err) {
    return { output: { error: errorMessage(err) }, isError: true };
  }
  const desc = offer.index.get(call.toolId);
  if (!desc) return { output: { error: `Unknown tool "${call.toolId}". Use only the tools you were offered.` }, isError: true };
  return gatedCall(ctx, st, desc, call.input, prompts);
}

function guarded(st: ActiveRun, call: { toolId: string; input: Record<string, unknown> }, out: ToolOutcome): ToolOutcome {
  const verdict = st.guard.afterCall(call.toolId, call.input, out.output);
  return verdict.kind === "loop" ? { ...out, loop: verdict } : out;
}

function bridgeSearch(ctx: EngineCtx, st: ActiveRun, offer: ToolOffer, call: { callId: string; toolId: string; input: Record<string, unknown> }): ToolOutcome {
  const q = parseInput(ToolSearchInput, call.input, "tool_search");
  const queries = (Array.isArray(q.queries) ? q.queries : [q.queries]).map((s) => s.trim()).filter(Boolean).slice(0, 8);
  const tools: Record<string, { description: string }> = {};
  const results = queries.map((query) => {
    const hits = searchCatalog(offer.catalog, query, q.limit ?? 5);
    for (const h of hits) tools[h.id] ??= { description: h.description };
    return { query, matches: hits.map((h) => h.id) };
  });
  const output = { results, tools, totalAvailable: offer.catalog.length };
  traceBridge(ctx, st, call, output);
  return { output, isError: false };
}

function bridgeDescribe(ctx: EngineCtx, st: ActiveRun, offer: ToolOffer, call: { callId: string; toolId: string; input: Record<string, unknown> }): ToolOutcome {
  const q = parseInput(ToolDescribeInput, call.input, "tool_describe");
  const names = [...new Set(Array.isArray(q.names) ? q.names : [q.names])].slice(0, 10);
  const tools: Record<string, { description: string; inputSchema: Record<string, unknown> }> = {};
  const unknown: string[] = [];
  for (const name of names) {
    const d = offer.index.get(name);
    if (d) tools[name] = { description: d.description, inputSchema: modelSchema(d, offer.docs) };
    else unknown.push(name);
  }
  const output = { tools, ...(unknown.length ? { unknown } : {}) };
  traceBridge(ctx, st, call, output);
  return { output, isError: false };
}

async function bridgeCall(
  ctx: EngineCtx,
  st: ActiveRun,
  offer: ToolOffer,
  prompts: Prompts,
  call: { callId: string; toolId: string; input: Record<string, unknown> },
): Promise<ToolOutcome> {
  const q = parseInput(ToolCallInput, call.input, "tool_call");
  const results: unknown[] = [];
  let loop: LoopVerdict | undefined;
  let anyError = false;
  for (const c of q.calls) {
    if (st.end) {
      results.push({ name: c.name, ok: false, error: "Skipped: the run is stopping." });
      continue;
    }
    const desc = offer.index.get(c.name);
    if (!desc || BRIDGE_TOOL_IDS.has(c.name)) {
      results.push({ name: c.name, ok: false, error: `Unknown tool "${c.name}". Find tools with tool_search first.` });
      anyError = true;
      continue;
    }
    const out = await gatedCall(ctx, st, desc, c.arguments ?? {}, prompts);
    results.push({ name: c.name, ok: !out.isError, ...(out.isError ? { error: out.output } : { output: out.output }) });
    anyError ||= out.isError;
    if (out.loop && out.loop.kind !== "ok" && loop?.kind !== "loop") loop = out.loop;
    if (st.signal.aborted || loop?.kind === "loop") break;
  }
  return { output: { results }, isError: anyError && results.length === 1, ...(loop ? { loop } : {}) };
}

/** Bridge searches are traced like tool calls but never reach the gate: they only read the agent's own catalog. */
function traceBridge(ctx: EngineCtx, st: ActiveRun, call: { toolId: string; input: Record<string, unknown> }, output: unknown): void {
  const id = newId("tcl");
  ctx.emit(st, "run.tool.call", toolCallRecord(st, id, call.toolId, call.input));
  ctx.emit(st, "run.tool.result", { callId: id, ok: true, output, gate: "allowed", durationMs: 0, costUsd: 0 });
}

function toolCallRecord(st: ActiveRun, id: string, toolId: string, input: Record<string, unknown>, changeProposalId?: string): ToolCall {
  return {
    id,
    runId: st.run.id,
    agentId: st.agent.id,
    ...(st.task ? { taskId: st.task.id } : {}),
    toolId,
    input,
    ...(changeProposalId ? { changeProposalId } : {}),
    at: nowIso(),
  };
}

/**
 * One real tool call through the ToolGate: trace events, approval wait, change-ledger bookkeeping
 * and loop detection.
 */
async function gatedCall(ctx: EngineCtx, st: ActiveRun, desc: ToolDescriptor, rawInput: Record<string, unknown>, prompts: Prompts): Promise<ToolOutcome> {
  const { deps, limits } = ctx;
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
  const call = toolCallRecord(st, newId("tcl"), desc.id, input, changeProposalId);
  ctx.emit(st, "run.tool.call", call);
  const gateCtx = { agent: st.agent, runId: st.run.id, ...(st.task ? { taskId: st.task.id } : {}), signal: st.signal };
  let result = await callGate(ctx, call, gateCtx);
  if (result.gate === "pending-approval") result = await waitForApproval(ctx, st, call, gateCtx, result);
  ctx.emit(st, "run.tool.result", result.output === undefined ? result : { ...result, output: capOutput(result.output, limits.maxToolResultChars) });

  if (result.ok && changeProposalId && deps.changes) {
    try {
      deps.changes.markApplied(changeProposalId);
    } catch (err) {
      ctx.system(st, "warn", `change ${changeProposalId} not marked applied: ${errorMessage(err)}`);
    }
  }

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

async function callGate(ctx: EngineCtx, call: ToolCall, gateCtx: Parameters<EngineCtx["deps"]["tools"]["call"]>[1]): Promise<ToolResult> {
  const started = Date.now();
  try {
    return await ctx.deps.tools.call(call, gateCtx);
  } catch (err) {
    return { callId: call.id, ok: false, error: errorMessage(err), gate: "allowed", durationMs: Date.now() - started, costUsd: 0 };
  }
}

/**
 * CONTRACT-PROPOSAL: ToolResult should carry `approvalId` when gate = "pending-approval". Until then the
 * engine reads it from `output.approvalId`. When the gate waits for approvals itself, this is never reached.
 */
async function waitForApproval(
  ctx: EngineCtx,
  st: ActiveRun,
  call: ToolCall,
  gateCtx: Parameters<EngineCtx["deps"]["tools"]["call"]>[1],
  pending: ToolResult,
): Promise<ToolResult> {
  const approvalId = isRecord(pending.output) ? asString(pending.output["approvalId"]) : undefined;
  const approvals = ctx.deps.approvals;
  if (!approvalId || !approvals) return pending;
  st.run.status = "waiting-approval";
  ctx.persist(st);
  try {
    let decided: Awaited<ReturnType<typeof approvals.waitFor>>;
    try {
      decided = await approvals.waitFor(approvalId, st.signal);
    } catch (err) {
      if (st.signal.aborted) throw err;
      return { callId: call.id, ok: false, error: `Approval ${approvalId} could not be resolved: ${errorMessage(err)}`, gate: "denied", durationMs: 0, costUsd: 0 };
    }
    if (decided.status !== "approved") {
      return { callId: call.id, ok: false, error: `Not approved (${decided.status}).`, gate: "denied", durationMs: 0, costUsd: 0 };
    }
    return await callGate(ctx, call, gateCtx);
  } finally {
    if (st.run.status === "waiting-approval") st.run.status = "running";
    ctx.persist(st);
  }
}
