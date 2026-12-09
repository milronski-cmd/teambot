import {
  actor,
  driverRefParts,
  ModelRole,
  newId,
  ServiceError,
  systemClock,
  type ChatMessage,
  type ExternalAgentDriver,
  type ModelChoice,
  type Run,
  type RunRequest,
  type RunStatus,
} from "@teambot/contracts";
import { engineTools } from "./engine-tools.ts";
import { exhaustedWindows, externalLoop, findDriver } from "./external.ts";
import { isExternalModel, nativeLoop } from "./native.ts";
import { continuedRun, conversationHistory, preparePrompt } from "./prepare.ts";
import { Prompts } from "./prompts.ts";
import { RunStore } from "./run-store.ts";
import { ActiveRun, EngineCtx, engineReport, inputAuthor, publishScoped } from "./state.ts";
import { DEFAULT_LIMITS, type EngineDeps, type EngineRuntime } from "./types.ts";
import { modelErrorText, timeoutText } from "./person-text.ts";
import { capText, emptyUsage, errorMessage, untilAborted, withTimeout } from "./util.ts";

const OUTPUT_CHARS = 20_000;

type Execution =
  | { kind: "native"; choice: ModelChoice }
  | { kind: "external"; driver: ExternalAgentDriver; model?: string }
  | { kind: "paused"; summary: string; reason: "paused-for-model" | "usage-limit"; retryAt?: string }
  | { kind: "unavailable"; reason: string };

/**
 * Creates the agent runtime and registers the engine's platform tools (task_report, ask_user) in the ToolGate.
 * See README.md for the deps; only bus, db, models and tools are required.
 */
export function createAgentRuntime(deps: EngineDeps): EngineRuntime {
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const clock = deps.now ?? systemClock;
  const store = new RunStore(deps.db, clock);
  const ctx = new EngineCtx(deps, limits, store, clock);
  const registered = engineTools(ctx, Prompts.load(deps.promptsDir).toolDocs());
  for (const t of registered) deps.tools.register(t.descriptor, t.handler, t.describeCall ? { describeCall: t.describeCall } : {});
  const background = new Set<Promise<void>>();
  const running = new Map<string, Promise<Run>>();
  let closed = false;

  const unsubscribe = deps.bus.subscribe(
    (e) => {
      if (e.type !== "approval.requested" && e.type !== "approval.resolved") return;
      const st = e.data.runId ? ctx.active.get(e.data.runId) : undefined;
      if (st) ctx.approvalWait(st, e.data.id, e.type === "approval.requested" && e.data.status === "pending");
    },
    (e) => e.type === "approval.requested" || e.type === "approval.resolved",
  );

  function start(req: RunRequest): { run: Run; done: Promise<Run> } {
    if (closed) throw new ServiceError("engine-closed", 503, ctx.text("error.closing"));
    const agent = req.agent;
    if (!agent.enabled) throw new ServiceError("agent-disabled", 409, ctx.text("error.agentDisabled", { slug: agent.slug }));
    const run: Run = {
      id: newId("run"),
      agentId: agent.id,
      ...(req.task ? { taskId: req.task.id } : {}),
      ...(req.threadId ? { threadId: req.threadId } : {}),
      model: agent.model.primary,
      status: "running",
      skillsLoaded: [],
      usage: emptyUsage(),
      startedAt: ctx.nowIso(),
    };
    const st = new ActiveRun(run, agent, req.task, req.threadId, req.input, limits);
    ctx.persist(st);
    ctx.active.set(run.id, st);
    const callerSignal = req.signal;
    const onCallerAbort = () => st.controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) onCallerAbort();
    else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    ctx.emit(st, "run.started", structuredClone(st.run));
    const done = execute(st, req).finally(() => {
      ctx.active.delete(run.id);
      running.delete(run.id);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    });
    running.set(run.id, done);
    return { run: structuredClone(st.run), done };
  }

  async function execute(st: ActiveRun, req: RunRequest): Promise<Run> {
    try {
      const prompts = Prompts.load(deps.promptsDir);
      const continued = continuedRun(ctx, st);
      st.history = conversationHistory(ctx, st, continued);
      st.transcript.push({ role: "user", parts: [{ type: "text", text: req.input }], author: inputAuthor(req.task) });
      // The model first: without one the run ends now, not after memory recall and skill routing (embeddings,
      // which on first use download the local model).
      const plan = await chooseExecution(st);
      st.signal.throwIfAborted();
      if (plan.kind === "paused") {
        st.finish("paused", { report: engineReport("paused", plan.summary, { reason: plan.reason, ...(plan.retryAt ? { retryAt: plan.retryAt } : {}) }), error: plan.summary });
      } else if (plan.kind === "unavailable") {
        throw new Error(plan.reason);
      } else {
        const prompt = await untilAborted(preparePrompt(ctx, st, prompts, req.context ?? []), st.signal);
        st.signal.throwIfAborted();
        if (plan.kind === "external") await externalLoop(ctx, st, prompts, plan.driver, prompt, continued, plan.model);
        else await nativeLoop(ctx, st, prompts, prompt, plan.choice);
      }
    } catch (err) {
      if (st.signal.aborted) {
        const why = stopReason(st);
        st.end ??= { status: "stopped", ...(why ? { error: why } : {}) };
      } else {
        st.end = { status: "failed", error: errorMessage(err) };
      }
    }
    return finalize(st);
  }

  async function finalize(st: ActiveRun): Promise<Run> {
    const end = st.end ?? { status: "succeeded" as RunStatus };
    st.run.status = end.status;
    if (end.error) st.run.error = end.error;
    if (st.task && !st.run.report) st.run.report = closingReport(st, end.status, end.error);
    const output = outputOf(st);
    if (output) st.run.output = output;
    ctx.syncSkills(st);
    st.run.endedAt = ctx.nowIso();
    ctx.active.delete(st.run.id);
    try {
      ctx.persist(st);
    } catch (err) {
      ctx.system(st, "error", ctx.text("run.notSaved", { id: st.run.id, error: errorMessage(err) }));
    }
    ctx.emit(st, "run.finished", structuredClone(st.run));
    const result = structuredClone(st.run);
    await afterRun(st, result);
    return result;
  }

  /** Task runs always end with a report; these are the engine's for runs that ended without one. */
  function closingReport(st: ActiveRun, status: RunStatus, error: string | undefined): Run["report"] {
    switch (status) {
      case "stopped":
        return engineReport("paused", ctx.text("run.stoppedEarly"));
      case "failed":
        return engineReport("stuck", ctx.text("run.failed", { error: error ?? ctx.text("run.unknownError") }));
      case "paused":
        return engineReport("paused", error ?? ctx.text("run.paused"));
      default: {
        const text = st.lastAssistantText();
        return engineReport("stuck", text ? capText(text, 2000) : ctx.text("run.noReport"), { reason: "no-report" });
      }
    }
  }

  /** Final assistant text; in a chat run that asks the user, the question is the reply. */
  function outputOf(st: ActiveRun): string | undefined {
    const q = st.run.report?.outcome === "ask-user" && !st.task ? st.run.report.question : undefined;
    const text = q ? [q.text, ...q.options.map((o) => `- ${o}`)].join("\n") : st.lastAssistantText();
    return text ? capText(text, OUTPUT_CHARS) : undefined;
  }

  function stopReason(st: ActiveRun): string | undefined {
    const r: unknown = st.signal.reason;
    if (r === "stopped" || r === undefined) return undefined;
    return typeof r === "string" ? r : errorMessage(r);
  }

  /**
   * cli:/acp: refs (also "role:" refs that resolve to one) run through their driver when it is installed, logged in
   * and has subscription left; otherwise the next ref is tried. API refs run natively with the rest of the chain as
   * the ModelChoice, so the ModelGateway does the fallbacks and the pause rule.
   */
  async function chooseExecution(st: ActiveRun): Promise<Execution> {
    const model = st.agent.model;
    const refs = [model.primary, ...model.fallback];
    const reasons: string[] = [];
    let limited: { retryAt?: string } | undefined;
    for (let i = 0; i < refs.length; i++) {
      const ref = refs[i] as string;
      let resolved = ref;
      if (ref.startsWith("role:")) {
        const role = ModelRole.safeParse(ref.slice(5));
        if (!role.success) {
          reasons.push(ctx.text("model.unknownRole", { ref }));
          continue;
        }
        try {
          resolved = await withTimeout(deps.models.resolve(role.data), limits.driverCheckTimeoutMs, timeoutText(ctx, ctx.text("timeout.modelRouting", { ref }), limits.driverCheckTimeoutMs));
        } catch (err) {
          const why = ctx.text("model.routingFailed", { ref, error: modelErrorText(ctx, err) });
          reasons.push(why);
          if (model.pauseInsteadOfWeakerFallback) return { kind: "paused", summary: why, reason: "paused-for-model" };
          continue;
        }
      }
      if (!isExternalModel(resolved)) {
        const rest = refs.slice(i + 1).filter((r) => !isExternalModel(r));
        return { kind: "native", choice: { primary: ref, fallback: rest, pauseInsteadOfWeakerFallback: model.pauseInsteadOfWeakerFallback } };
      }
      const check = await checkDriver(resolved);
      const cliModel = driverRefParts(resolved).model;
      if (check.ok) return { kind: "external", driver: check.driver, ...(cliModel ? { model: cliModel } : {}) };
      reasons.push(check.reason);
      if (check.limited) limited = { ...(check.retryAt ? { retryAt: check.retryAt } : {}) };
      if (model.pauseInsteadOfWeakerFallback) {
        return { kind: "paused", summary: check.reason, reason: check.limited ? "usage-limit" : "paused-for-model", ...(check.retryAt ? { retryAt: check.retryAt } : {}) };
      }
    }
    const reason = reasons.join("; ") || ctx.text("model.noneConfigured");
    if (limited) return { kind: "paused", summary: reason, reason: "usage-limit", ...(limited.retryAt ? { retryAt: limited.retryAt } : {}) };
    return { kind: "unavailable", reason };
  }

  async function checkDriver(ref: string): Promise<{ ok: true; driver: ExternalAgentDriver } | { ok: false; reason: string; limited?: boolean; retryAt?: string }> {
    const driver = findDriver(deps.drivers, ref);
    if (!driver) return { ok: false, reason: ctx.text("model.noDriver", { ref }) };
    const a = await withTimeout(driver.available(), limits.driverCheckTimeoutMs, timeoutText(ctx, driver.label, limits.driverCheckTimeoutMs)).catch((err: unknown) => ({ ok: false, detail: errorMessage(err), loggedIn: undefined }));
    if (!a.ok || a.loggedIn === false) {
      const key = `model.${a.loggedIn === false ? "driverLoggedOut" : "driverUnavailable"}${a.detail ? "Detail" : ""}`;
      return { ok: false, reason: ctx.text(key, { label: driver.label, detail: a.detail ?? "" }) };
    }
    const full = await exhaustedWindows(ctx, driver);
    if (full) {
      const reason = ctx.text(full.retryAt ? "model.usageLimitUntil" : "model.usageLimit", { label: driver.label, windows: full.names.join(", "), until: full.retryAt ?? "" });
      return { ok: false, limited: true, reason, ...(full.retryAt ? { retryAt: full.retryAt } : {}) };
    }
    return { ok: true, driver };
  }

  async function afterRun(st: ActiveRun, run: Run): Promise<void> {
    if (limits.afterRun === "off") return;
    const transcript = structuredClone(st.transcript);
    const jobs: { name: string; job: () => unknown }[] = [];
    const { memory, knowledge, skills } = deps;
    if (skills) jobs.push({ name: "skillOutcome", job: () => skills.recordOutcome(run.id, run.report?.outcome ?? "stopped") });
    if (st.modelCalls > 0) {
      if (memory) jobs.push({ name: "memoryCapture", job: () => memory.captureFromTurn(st.agent, transcript, run.id) });
      if (knowledge && st.task) jobs.push({ name: "reflection", job: () => knowledge.reflect(run, transcript) });
    }
    if (!jobs.length) return;
    const work = Promise.allSettled(jobs.map((j) => Promise.resolve().then(j.job))).then((results) => {
      results.forEach((r, i) => {
        if (r.status === "rejected") ctx.system(st, "warn", ctx.text(`warn.afterRun.${jobs[i]?.name}`, { error: errorMessage(r.reason) }));
      });
    });
    if (limits.afterRun === "await") return work;
    background.add(work);
    void work.finally(() => background.delete(work));
  }

  async function settled(): Promise<void> {
    while (background.size) await Promise.allSettled([...background]);
  }

  return {
    start,
    async run(req) {
      return start(req).done;
    },
    async steer(runId: string, text: string) {
      const st = ctx.active.get(runId);
      if (!st) throw new ServiceError("run-not-running", 409, ctx.text("error.runNotRunning", { id: runId }));
      if (!text.trim()) return;
      const ext = st.external;
      if (ext?.sessionId && ext.driver.steer) {
        await ext.driver.steer(ext.sessionId, text);
        st.transcript.push({ role: "user", parts: [{ type: "text", text }], author: actor.user });
        return;
      }
      st.steers.push(text);
    },
    async stop(runId: string) {
      const st = ctx.active.get(runId);
      if (st) {
        st.controller.abort("stopped");
        return;
      }
      if (!store.getRun(runId)) throw new ServiceError("run-not-found", 404, ctx.text("error.runNotFound", { id: runId }));
    },
    get(runId) {
      const st = ctx.active.get(runId);
      return st ? structuredClone(st.run) : store.getRun(runId);
    },
    list(filter = {}) {
      return store.list(filter);
    },
    transcript(runId): ChatMessage[] {
      const st = ctx.active.get(runId);
      return st ? structuredClone(st.transcript) : store.transcript(runId);
    },
    active() {
      return [...ctx.active.keys()];
    },
    settled,
    recover() {
      const recovered: Run[] = [];
      const summary = ctx.text("run.interrupted");
      while (true) {
        const stale = store.list({ status: ["running", "waiting-approval"], limit: 500 }).filter((r) => !ctx.active.has(r.id));
        if (!stale.length) break;
        for (const r of stale) {
          const ended: Run = { ...r, status: "failed", error: summary, report: engineReport("stuck", summary, { reason: "interrupted" }), endedAt: ctx.nowIso() };
          store.putRun(ended);
          publishScoped(deps, { agentId: ended.agentId, runId: ended.id, ...(ended.taskId ? { taskId: ended.taskId } : {}) }, "run.finished", ended);
          recovered.push(ended);
        }
      }
      return recovered;
    },
    async close() {
      closed = true;
      for (const st of ctx.active.values()) st.controller.abort("stopped");
      await Promise.allSettled([...running.values()]);
      for (const t of registered) deps.tools.unregister(t.descriptor.id);
      unsubscribe();
      await settled();
    },
  };
}
