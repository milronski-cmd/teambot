import { actor, modelErrorCode, newId, type ChatPart, type GenerateChunk, type ModelChoice, type Usage } from "@teambot/contracts";
import { compactMessages } from "./compaction.ts";
import type { PreparedPrompt } from "./prepare.ts";
import { systemPrompt } from "./prepare.ts";
import type { Prompts } from "./prompts.ts";
import { ENGINE_NOTE, engineReport, type ActiveRun, type EngineCtx } from "./state.ts";
import { buildToolOffer, executeToolCalls, type ModelToolCall, type ToolOffer } from "./tools.ts";
import { addUsage, capText, errorMessage, normalizeUsage } from "./util.ts";

const SUMMARY_CHARS = 2000;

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
  calls: ModelToolCall[];
  usage: Usage;
  model: string;
}

/**
 * The native turn loop: model <-> tools through the ToolGate until the model stops, a tool ends the run
 * (task_report, ask_user), the loop guard fires, the step limit is reached, the budget runs out or the run is
 * stopped. The ModelGateway gets the agent's ModelChoice and does fallbacks and spend booking itself.
 */
export async function nativeLoop(ctx: EngineCtx, st: ActiveRun, prompts: Prompts, prompt: PreparedPrompt, choice: ModelChoice): Promise<void> {
  const { limits } = ctx;
  const system = systemPrompt(prompt);
  const docs = prompts.toolDocs();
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
    let step: StepResult;
    try {
      step = await modelStep(ctx, st, system, offer, choice);
    } catch (err) {
      if (st.signal.aborted) throw err;
      if (pauseForModelError(st, err)) return;
      throw err;
    }

    st.modelCalls++;
    st.run.model = step.model;
    st.run.usage = addUsage(st.run.usage, step.usage);
    ctx.emit(st, "run.usage", step.usage);
    ctx.syncSkills(st);
    ctx.update(st);

    const parts: ChatPart[] = [];
    if (step.text) parts.push({ type: "text", text: step.text });
    for (const c of step.calls) parts.push({ type: "tool-call", callId: c.id, toolId: c.toolId, input: c.input });
    if (parts.length) st.transcript.push({ role: "assistant", parts });

    if (step.calls.length === 0) {
      if (st.steers.length) continue;
      if (st.task && !st.run.report) {
        if (!nudged) {
          nudged = true;
          st.transcript.push({ role: "user", parts: [{ type: "text", text: prompts.render("report-missing") }], author: ENGINE_NOTE });
          continue;
        }
        noReport(st);
        return;
      }
      st.end ??= { status: "succeeded" };
      return;
    }

    const outcomes = await executeToolCalls(ctx, st, offer, prompts, step.calls);
    st.transcript.push({
      role: "tool",
      parts: step.calls.map((c, i) => {
        const out = outcomes[i];
        return { type: "tool-result", callId: c.id, toolId: c.toolId, output: out?.output, ...(out?.isError ? { isError: true } : {}) };
      }),
    });

    const loop = outcomes.find((o) => o.loop?.kind === "loop")?.loop;
    if (loop?.kind === "loop") {
      escalate(st, "loop-detected", `Stopped: ${loop.toolId} was called ${loop.count} times with the same input${loop.why === "same-result" ? " and the same result" : ""}. Needs a decision on how to continue.`);
      return;
    }
    if (st.end) return;
  }
}

async function modelStep(ctx: EngineCtx, st: ActiveRun, system: string, offer: ToolOffer, choice: ModelChoice): Promise<StepResult> {
  const messageId = newId("msg");
  let text = "";
  const calls: ModelToolCall[] = [];
  let finish: Extract<GenerateChunk, { type: "finish" }> | undefined;
  const { messages, compacted } = compactMessages([...st.history, ...st.transcript], {
    maxChars: ctx.limits.maxContextChars,
    keepRecentToolResults: ctx.limits.keepRecentToolResults,
    inputIndex: st.history.length,
  });
  if (compacted && !st.compacted) {
    st.compacted = true;
    ctx.system(st, "info", "the conversation was compacted to fit the context window (old tool outputs elided)");
  }
  const stream = ctx.deps.models.stream({
    choice,
    system,
    messages,
    ...(offer.specs.length ? { tools: offer.specs } : {}),
    signal: st.signal,
    agentId: st.agent.id,
    runId: st.run.id,
    ...(st.task ? { taskId: st.task.id } : {}),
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
        calls.push({ id: newId("tcl"), toolId: chunk.toolId, input: chunk.input ?? {}, ...(chunk.invalid ? { invalid: true } : {}) });
        break;
      case "finish":
        finish = chunk;
        break;
    }
  }
  if (finish?.reason === "error") throw new ModelCallError(`The model returned an error${finish.model ? ` (${finish.model})` : ""}.`);
  return { text, calls, usage: normalizeUsage(finish?.usage), model: finish?.model ?? st.run.model };
}

function drainSteers(st: ActiveRun): void {
  while (st.steers.length) {
    const text = st.steers.shift();
    if (text) st.transcript.push({ role: "user", parts: [{ type: "text", text }], author: actor.user });
  }
}

/** ModelGateway errors that pause the work instead of failing it. */
export function pauseForModelError(st: ActiveRun, err: unknown): boolean {
  const code = modelErrorCode(err);
  const message = errorMessage(err);
  if (code === "paused-for-model") {
    const retryAt = (err as { retryAt?: unknown }).retryAt;
    st.finish("paused", {
      report: engineReport("paused", `Paused: no suitable model is available right now. ${message}`, { reason: "paused-for-model", ...(typeof retryAt === "string" ? { retryAt } : {}) }),
      error: message,
    });
    return true;
  }
  if (code === "budget-exceeded") {
    st.finish("paused", { report: engineReport("paused", `Paused: the budget limit is reached. ${message}`, { reason: "budget-exceeded" }), error: message });
    return true;
  }
  return false;
}

/** BudgetService.allow before each model call or CLI turn, plus the task's own usdPerTask ceiling. Pauses, never continues. */
export function budgetAllows(ctx: EngineCtx, st: ActiveRun): boolean {
  const budget = ctx.deps.budget;
  if (budget && !budget.allow(st.agent.id)) {
    const summary = "Budget limit reached for this agent; the run is paused.";
    st.finish("paused", { report: engineReport("paused", summary, { reason: "budget-exceeded" }), error: summary });
    return false;
  }
  const perTask = st.task?.budget.usdPerTask;
  if (perTask !== undefined && st.task) {
    const spent = st.task.usage.costUsd + st.run.usage.costUsd;
    if (spent >= perTask) {
      const summary = `Task budget of $${perTask} reached ($${spent.toFixed(4)} spent); the run is paused.`;
      st.finish("paused", { report: engineReport("paused", summary, { reason: "budget-exceeded" }), error: summary });
      return false;
    }
  }
  return true;
}

/** Loop guard and step limit: the run stops and the task goes up the stuck ladder. */
export function escalate(st: ActiveRun, reason: "loop-detected" | "max-steps", summary: string): void {
  st.finish("stopped", { report: engineReport("stuck", summary, { reason }), error: `${reason}: ${summary}` });
}

/** A task run that ended without task_report, also after the nudge. */
export function noReport(st: ActiveRun): void {
  const text = st.lastAssistantText();
  const summary = text ? capText(text, SUMMARY_CHARS) : "The agent ended its turn without a report.";
  st.finish("succeeded", { report: engineReport("stuck", summary, { reason: "no-report" }) });
}
