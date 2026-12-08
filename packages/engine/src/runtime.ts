import { newId, nowIso, type AgentDefinition, type ChatMessage, type ExternalAgentDriver, type Run } from "@teambot/contracts";
import { coreTools } from "./core-tools.ts";
import { externalLoop, findDriver } from "./external.ts";
import { isExternalModel, nativeLoop } from "./native.ts";
import { prepareSystem, threadHistory } from "./prepare.ts";
import { Prompts } from "./prompts.ts";
import { RunStore } from "./run-store.ts";
import { ActiveRun, EngineCtx } from "./state.ts";
import { DEFAULT_LIMITS, type EngineDeps, type EngineRun, type EngineRunRequest, type EngineRuntime } from "./types.ts";
import { emptyUsage, errorMessage } from "./util.ts";

type Execution =
  | { kind: "native"; models: string[] }
  | { kind: "external"; driver: ExternalAgentDriver }
  | { kind: "unavailable"; pause: boolean; reason: string };

/**
 * Creates the agent runtime and registers the engine's core tools in the ToolGate.
 * See README.md for the deps; only bus, db, models and tools are required.
 */
export function createAgentRuntime(deps: EngineDeps): EngineRuntime {
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const store = new RunStore(deps.db);
  const ctx = new EngineCtx(deps, limits, store);
  const registered = coreTools(ctx, Prompts.load(deps.promptsDir).toolDocs());
  for (const t of registered) deps.tools.register(t.descriptor, t.handler);
  const background = new Set<Promise<void>>();

  function start(req: EngineRunRequest): { runId: string; done: Promise<EngineRun> } {
    const agent = req.agent;
    if (!agent.enabled) throw new Error(`Agent ${agent.slug} is disabled`);
    const runId = req.runId ?? newId("run");
    if (ctx.active.has(runId) || store.getRun(runId)) throw new Error(`Run ${runId} already exists`);
    const run: Run = {
      id: runId,
      agentId: agent.id,
      ...(req.task ? { taskId: req.task.id } : {}),
      ...(req.threadId ? { threadId: req.threadId } : {}),
      model: agent.model.primary,
      status: "running",
      skillsLoaded: [],
      usage: emptyUsage(),
      startedAt: nowIso(),
    };
    const st = new ActiveRun(run, agent, req.task, req.threadId, req.input, limits);
    ctx.persist(st);
    ctx.active.set(runId, st);
    const callerSignal = req.signal;
    const onCallerAbort = () => st.controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) onCallerAbort();
    else callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    ctx.emit(st, "run.started", structuredClone(st.run));
    const done = execute(st, req).finally(() => {
      ctx.active.delete(runId);
      callerSignal?.removeEventListener("abort", onCallerAbort);
    });
    return { runId, done };
  }

  async function execute(st: ActiveRun, req: EngineRunRequest): Promise<EngineRun> {
    try {
      const prompts = Prompts.load(deps.promptsDir);
      st.history = threadHistory(ctx, req.threadId, req.input);
      st.transcript.push({ role: "user", parts: [{ type: "text", text: req.input }] });
      const system = await prepareSystem(ctx, st, prompts, req.context ?? []);
      st.signal.throwIfAborted();
      const plan = await chooseExecution(st.agent);
      if (plan.kind === "external") await externalLoop(ctx, st, prompts, plan.driver, system);
      else if (plan.kind === "native") await nativeLoop(ctx, st, prompts, prompts.toolDocs(), system, plan.models);
      else st.end = { status: plan.pause ? "paused" : "failed", error: plan.reason };
    } catch (err) {
      if (st.signal.aborted) st.end ??= { status: "stopped", ...(stopReason(st) ? { error: stopReason(st) } : {}) };
      else st.end = { status: "failed", error: errorMessage(err) };
    }
    const end = st.end ?? { status: "succeeded" };
    st.run.status = end.status;
    if (end.error) st.run.error = end.error;
    st.run.endedAt = nowIso();
    ctx.persist(st);
    ctx.emit(st, "run.finished", structuredClone(st.run));
    const result: EngineRun = { ...structuredClone(st.run), ...(st.report ? { report: structuredClone(st.report) } : {}) };
    await afterRun(st, result);
    return result;
  }

  function stopReason(st: ActiveRun): string | undefined {
    const r: unknown = st.signal.reason;
    if (r === "stopped" || r === undefined) return undefined;
    return typeof r === "string" ? r : errorMessage(r);
  }

  async function chooseExecution(agent: AgentDefinition): Promise<Execution> {
    const candidates = [agent.model.primary, ...agent.model.fallback];
    const reasons: string[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const ref = candidates[i] as string;
      if (!isExternalModel(ref)) return { kind: "native", models: candidates.slice(i).filter((r) => !isExternalModel(r)) };
      const driver = findDriver(deps.drivers, ref);
      let why: string;
      if (!driver) {
        why = `No driver is installed for ${ref}`;
      } else {
        const a = await driver.available().catch((err: unknown) => ({ ok: false, detail: errorMessage(err), loggedIn: undefined }));
        if (a.ok && a.loggedIn !== false) return { kind: "external", driver };
        why = `${driver.label} is not available${a.loggedIn === false ? " (not logged in)" : ""}${a.detail ? `: ${a.detail}` : ""}`;
      }
      reasons.push(why);
      if (agent.model.pauseInsteadOfWeakerFallback) return { kind: "unavailable", pause: true, reason: why };
    }
    return { kind: "unavailable", pause: false, reason: reasons.join("; ") || "No model configured" };
  }

  async function afterRun(st: ActiveRun, run: EngineRun): Promise<void> {
    if (limits.afterRun === "off" || st.modelCalls === 0) return;
    const transcript = structuredClone(st.transcript);
    const jobs: { name: string; job: () => unknown }[] = [];
    const { memory, knowledge, skills } = deps;
    if (memory) jobs.push({ name: "memory capture", job: () => memory.captureFromTurn(st.agent, transcript, run.id) });
    if (knowledge && (st.task || st.toolCalls > 0)) jobs.push({ name: "reflection", job: () => knowledge.reflect(run, transcript) });
    const outcome = st.report?.outcome ?? (run.status === "succeeded" ? "succeeded" : run.status === "failed" ? "failed" : run.status === "stopped" ? "stopped" : undefined);
    if (skills?.recordOutcome && run.skillsLoaded.length && outcome) {
      const skillList = run.skillsLoaded.map((s) => ({ skillId: s.skillId, version: s.version }));
      jobs.push({ name: "skill outcome", job: () => skills.recordOutcome?.({ runId: run.id, agentId: run.agentId, skills: skillList, outcome }) });
    }
    if (!jobs.length) return;
    const work = Promise.allSettled(jobs.map((j) => Promise.resolve().then(j.job))).then((results) => {
      results.forEach((r, i) => {
        if (r.status === "rejected") {
          deps.bus.publish({ type: "system", agentId: run.agentId, runId: run.id, data: { level: "warn", message: `${jobs[i]?.name} after run failed: ${errorMessage(r.reason)}` } });
        }
      });
    });
    if (limits.afterRun === "await") return work;
    background.add(work);
    void work.finally(() => background.delete(work));
  }

  function snapshot(st: ActiveRun): EngineRun {
    return { ...structuredClone(st.run), ...(st.report ? { report: structuredClone(st.report) } : {}) };
  }

  return {
    async run(req) {
      return start(req).done;
    },
    start,
    async steer(runId: string, text: string) {
      const st = ctx.active.get(runId);
      if (!st) throw new Error(`Run ${runId} is not running`);
      if (!text.trim()) return;
      const ext = st.external;
      if (ext?.sessionId && ext.driver.steer) {
        await ext.driver.steer(ext.sessionId, text);
        st.transcript.push({ role: "user", parts: [{ type: "text", text }] });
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
      if (!store.getRun(runId)) throw new Error(`Unknown run ${runId}`);
    },
    get(runId) {
      const st = ctx.active.get(runId);
      if (st) return snapshot(st);
      const run = store.getRun(runId);
      if (!run) return undefined;
      const report = store.report(runId);
      return { ...run, ...(report ? { report } : {}) };
    },
    list(filter = {}) {
      return store.listRuns().filter(
        (r) =>
          (!filter.agentId || r.agentId === filter.agentId) &&
          (!filter.taskId || r.taskId === filter.taskId) &&
          (!filter.status || filter.status.includes(r.status)),
      );
    },
    transcript(runId): ChatMessage[] {
      const st = ctx.active.get(runId);
      return st ? structuredClone(st.transcript) : store.transcript(runId);
    },
    active() {
      return [...ctx.active.keys()];
    },
    async settled() {
      while (background.size) await Promise.allSettled([...background]);
    },
    dispose() {
      for (const t of registered) deps.tools.unregister(t.descriptor.id);
    },
  };
}
