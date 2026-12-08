import { newId, type ChatPart, type GenerateChunk, type Usage } from "@teambot/contracts";
import type { LoopVerdict } from "./loop-guard.ts";
import type { Prompts, ToolDoc } from "./prompts.ts";
import type { ActiveRun, EngineCtx } from "./state.ts";
import { buildToolOffer, executeToolCall, type ToolOffer } from "./tools.ts";
import { addUsage, emptyUsage, errorMessage } from "./util.ts";

class ModelCallError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelCallError";
  }
}

export function isExternalModel(ref: string): boolean {
  return ref.startsWith("cli:") || ref.startsWith("acp:");
}

interface StepResult {
  text: string;
  calls: { callId: string; toolId: string; input: Record<string, unknown> }[];
  usage: Usage;
  model: string;
}

/**
 * The native turn loop: model <-> tools through the ToolGate until the model stops, a tool ends the
 * run (task_report, ask_user), the loop guard fires, the step limit is reached, the budget runs out
 * or the run is stopped. Model fallbacks are tried in order when a call fails.
 */
export async function nativeLoop(ctx: EngineCtx, st: ActiveRun, prompts: Prompts, docs: Map<string, ToolDoc>, system: string, models: string[]): Promise<void> {
  const { deps, limits } = ctx;
  let modelIndex = 0;
  let nudged = false;

  while (true) {
    st.signal.throwIfAborted();
    drainSteers(st);

    if (st.modelCalls >= limits.maxSteps) {
      escalate(st, "max-steps", `Stopped after ${limits.maxSteps} model steps without finishing. Needs a decision on how to continue.`);
      return;
    }
    if (!budgetAllows(ctx, st)) return;

    const offer = buildToolOffer(ctx, st, prompts, docs);
    const model = models[modelIndex];
    if (!model) throw new ModelCallError("No model available for this agent.");

    let step: StepResult;
    try {
      step = await modelStep(ctx, st, system, offer, model);
    } catch (err) {
      if (st.signal.aborted) throw err;
      const next = models[modelIndex + 1];
      if (next && !st.agent.model.pauseInsteadOfWeakerFallback) {
        deps.bus.publish({ type: "system", agentId: st.agent.id, runId: st.run.id, data: { level: "warn", message: `model ${model} failed (${errorMessage(err)}); falling back to ${next}` } });
        modelIndex++;
        continue;
      }
      if (next && st.agent.model.pauseInsteadOfWeakerFallback) {
        st.end = { status: "paused", error: `Model ${model} failed and this agent pauses instead of using a weaker fallback: ${errorMessage(err)}` };
        return;
      }
      throw err;
    }

    st.modelCalls++;
    st.run.model = step.model;
    st.run.usage = addUsage(st.run.usage, step.usage);
    ctx.emit(st, "run.usage", step.usage);
    if (deps.recordModelUsage && deps.budget) deps.budget.record(st.agent.id, step.usage, st.run.id);

    const parts: ChatPart[] = [];
    if (step.text) parts.push({ type: "text", text: step.text });
    for (const c of step.calls) parts.push({ type: "tool-call", callId: c.callId, toolId: c.toolId, input: c.input });
    if (parts.length) st.transcript.push({ role: "assistant", parts });

    if (step.calls.length === 0) {
      if (st.steers.length) continue;
      if (st.task && !st.report && !nudged) {
        nudged = true;
        st.transcript.push({ role: "user", parts: [{ type: "text", text: prompts.render("report-missing") }] });
        continue;
      }
      st.end ??= { status: "succeeded" };
      return;
    }

    const results: ChatPart[] = [];
    let loop: Extract<LoopVerdict, { kind: "loop" }> | undefined;
    for (const call of step.calls) {
      if (loop || st.signal.aborted) {
        results.push({ type: "tool-result", callId: call.callId, toolId: call.toolId, output: { error: "Skipped: the run is stopping." }, isError: true });
        continue;
      }
      const out = await executeToolCall(ctx, st, offer, prompts, call);
      results.push({ type: "tool-result", callId: call.callId, toolId: call.toolId, output: out.output, ...(out.isError ? { isError: true } : {}) });
      if (out.loop?.kind === "loop") loop = out.loop;
    }
    st.transcript.push({ role: "tool", parts: results });

    if (loop) {
      escalate(st, "loop-detected", `Stopped: ${loop.toolId} was called ${loop.count} times with the same input${loop.why === "same-result" ? " and the same result" : ""}. Needs a decision on how to continue.`);
      return;
    }
    if (st.end) return;
  }
}

async function modelStep(ctx: EngineCtx, st: ActiveRun, system: string, offer: ToolOffer, model: string): Promise<StepResult> {
  const messageId = newId("msg");
  let text = "";
  const calls: StepResult["calls"] = [];
  let finish: Extract<GenerateChunk, { type: "finish" }> | undefined;
  const stream = ctx.deps.models.stream({
    model,
    system,
    messages: [...st.history, ...st.transcript],
    ...(offer.specs.length ? { tools: offer.specs } : {}),
    signal: st.signal,
    agentId: st.agent.id,
    runId: st.run.id,
  });
  for await (const chunk of stream) {
    switch (chunk.type) {
      case "text":
        text += chunk.delta;
        ctx.emit(st, "run.text", { delta: chunk.delta, messageId });
        break;
      case "reasoning":
        ctx.emit(st, "run.reasoning", { delta: chunk.delta });
        break;
      case "tool-call":
        calls.push({ callId: chunk.callId, toolId: chunk.toolId, input: chunk.input ?? {} });
        break;
      case "finish":
        finish = chunk;
        break;
    }
  }
  if (finish?.reason === "error") throw new ModelCallError(`Model ${model} returned an error.`);
  return { text, calls, usage: { ...emptyUsage(), ...finish?.usage }, model: finish?.model ?? model };
}

function drainSteers(st: ActiveRun): void {
  while (st.steers.length) {
    const text = st.steers.shift();
    if (text) st.transcript.push({ role: "user", parts: [{ type: "text", text }] });
  }
}

/** BudgetService.allow per model call, plus the task's own usdPerTask ceiling. Pauses instead of continuing. */
export function budgetAllows(ctx: EngineCtx, st: ActiveRun): boolean {
  const budget = ctx.deps.budget;
  if (budget && !budget.allow(st.agent.id)) {
    st.end = { status: "paused", error: "Budget limit reached for this agent; the run is paused." };
    return false;
  }
  const perTask = st.task?.budget.usdPerTask;
  if (perTask !== undefined && st.task) {
    const spent = st.task.usage.costUsd + st.run.usage.costUsd;
    if (spent >= perTask) {
      st.end = { status: "paused", error: `Task budget of $${perTask} reached ($${spent.toFixed(4)} spent); the run is paused.` };
      ctx.deps.bus.publish({ type: "budget.limit", agentId: st.agent.id, runId: st.run.id, taskId: st.task.id, data: { scope: `task:${st.task.id}`, limitUsd: perTask, spentUsd: spent } });
      return false;
    }
  }
  return true;
}

export function escalate(st: ActiveRun, reason: "loop-detected" | "max-steps", summary: string): void {
  st.report = { outcome: "needs-decision", summary, evidence: [], followUps: [], by: "engine", reason };
  st.end = { status: "stopped", error: `${reason}: ${summary}` };
}
