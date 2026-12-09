import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemClock, type AgentDefinition, type Clock, type EventBus, type ModelChoice, type ModelGateway, type ModelRole, type TeamBotEvent } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { runChecks, type Judge } from "./checks.ts";
import { ScenarioClock } from "./clock.ts";
import { agentFromFixture, DEFAULT_FIXTURES_DIR, registerFixtureTools, skillFixturePath } from "./fixtures.ts";
import { createJudge } from "./judge.ts";
import { computeMetrics, familySummary, loadThresholds } from "./metrics.ts";
import { RecordingModelGateway, ScriptedModelGateway, type LoggedModelGateway } from "./model.ts";
import { resolveRefs, type RefContext } from "./refs.ts";
import { writeReport } from "./report.ts";
import { builtinScenarios } from "./scenarios/index.ts";
import { DEFAULT_RESOURCES_DIR, type EvalServices, type Observation, type ScenarioEnv, type ServicesFactory } from "./services.ts";
import { runStep, within, type StepContext } from "./steps.ts";
import { short } from "./text.ts";
import {
  EvalReport,
  Scenario,
  type Family,
  type Mode,
  type ScenarioInput,
  type ScenarioResult,
  type ServiceName,
  type Step,
  type ThresholdConfig,
  type UsageTotals,
} from "./types.ts";

export interface RunEvalsDeps {
  /** Builds the services under test for one scenario from a fresh environment (db, bus, model, temp home, clock). */
  services: ServicesFactory;
  /** offline (default): scripted fake models, runs in CI. live: real models through `model`. */
  mode?: Mode;
  /** Live mode: the real model gateway. Ignored offline. */
  model?: ModelGateway;
  /** Live mode: model for judge checks (default: `model`, role "critic"). */
  judgeModel?: ModelGateway;
  /** Defaults to the built-in suite. */
  scenarios?: ScenarioInput[];
  filter?: { families?: Family[]; ids?: string[]; tags?: string[] };
  /** Defaults to evals/thresholds.json. */
  thresholds?: ThresholdConfig;
  /** Previous report of the same mode; metrics that moved the wrong way by more than maxDrift count as regressions. */
  baseline?: EvalReport;
  /** Write the reports here (omit to skip writing). `baseline-<mode>.json` (the next baseline) only for unfiltered runs. */
  reportDir?: string;
  /** Runs kept in reportDir (default 50). */
  keepReports?: number;
  /** Bound on every service call and wait; default 15 s offline, 10 min live. */
  timeoutMs?: number;
  concurrency?: number;
  /** Fail the run when a scenario is skipped because the wiring lacks a service it needs (use once everything is wired). */
  requireAll?: boolean;
  /** Live mode: model for the fixture agents (default: whatever the gateway resolves for "act"). */
  agentModel?: ModelChoice;
  /** Live mode: critic model for the fixture agents (default: gateway's "critic"). */
  criticModel?: string;
  fixturesDir?: string;
  promptsDir?: string;
  /** Root with prompts/, templates/ and skills/ handed to the wiring (default: the repo root). */
  resourcesDir?: string;
  /** Optional: progress goes out as system events (dashboard). */
  bus?: EventBus;
  /** Called after each scenario. If it throws, no further scenario starts and runEvals rejects with that error. */
  onScenario?: (r: ScenarioResult) => void;
  /** Base clock of the run (report times, "@now" references); scenario clocks follow it. */
  now?: Clock;
}

const EMPTY_USAGE = (): UsageTotals => ({ inputTokens: 0, outputTokens: 0, costUsd: 0, calls: 0 });

const addUsage = (a: UsageTotals, b: UsageTotals): UsageTotals => ({
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  costUsd: a.costUsd + b.costUsd,
  calls: a.calls + b.calls,
});

function usageOf(model: LoggedModelGateway): UsageTotals {
  const u = EMPTY_USAGE();
  for (const c of model.calls()) {
    u.inputTokens += c.usage.inputTokens;
    u.outputTokens += c.usage.outputTokens;
    u.costUsd += c.usage.costUsd;
    u.calls++;
  }
  return u;
}

const ORCHESTRATED: Step["do"][] = ["submit", "waitTask", "chat", "goalUpsert", "kpiReading"];
const LEDGER: Step["do"][] = ["proposeChange", "markApplied", "evaluateChange", "changeStats"];

/** Services a scenario cannot run without, declared plus implied by its steps and fixtures. */
export function requiredServices(s: Scenario): ServiceName[] {
  const need = new Set<ServiceName>(s.requires);
  const steps = [...s.setup, ...s.act];
  const runsAgents = steps.some((x) => x.do === "submit" || x.do === "chat");
  if (steps.some((x) => ORCHESTRATED.includes(x.do))) need.add("orchestrator");
  if (runsAgents && s.agents.length) need.add("agents");
  if (runsAgents && s.tools.length) need.add("tools");
  if (steps.some((x) => x.do === "deliberate")) need.add("council");
  if (steps.some((x) => LEDGER.includes(x.do))) need.add("ledger");
  if (steps.some((x) => x.do.startsWith("memory"))) need.add("memory");
  if (s.skills.length || steps.some((x) => x.do.startsWith("skill"))) need.add("skills");
  if (steps.some((x) => x.do === "knowledgeReflect")) need.add("knowledge");
  if (steps.some((x) => x.do === "approvalDecide")) need.add("approvals");
  return [...need];
}

interface RunCtx {
  mode: Mode;
  deps: RunEvalsDeps;
  timeoutMs: number;
  fixturesDir: string;
  resourcesDir: string;
  now: Clock;
}

async function agentModels(mode: Mode, model: LoggedModelGateway, deps: RunEvalsDeps): Promise<{ agent: ModelChoice; critic?: string }> {
  if (model instanceof ScriptedModelGateway) return { agent: { primary: model.modelFor("act"), fallback: [], pauseInsteadOfWeakerFallback: false }, critic: model.modelFor("critic") };
  const primary = deps.agentModel ?? { primary: await model.resolve("act"), fallback: [], pauseInsteadOfWeakerFallback: false };
  const critic = deps.criticModel ?? (await model.resolve("critic").catch(() => undefined));
  return mode === "live" && critic ? { agent: primary, critic } : { agent: primary };
}

/**
 * Builds the scenario's services within the timeout. A factory that finishes after its timeout is closed as soon as
 * it does, so its database handles, timers and child processes do not outlive the scenario.
 */
async function buildServices(factory: ServicesFactory, env: ScenarioEnv, timeoutMs: number): Promise<EvalServices> {
  const building = Promise.resolve().then(() => factory(env));
  try {
    return await within("services factory", timeoutMs, building);
  } catch (err) {
    void building.then(
      (late) => Promise.resolve(late.close?.()).catch(() => undefined),
      () => undefined,
    );
    throw err;
  }
}

/** Runs one scenario in a fresh environment and scores it. Never throws. */
export async function runScenario(scenario: Scenario, ctx: RunCtx): Promise<ScenarioResult> {
  const started = Date.now();
  const clock = new ScenarioClock(ctx.now);
  const refs: RefContext = { vars: {}, agentIds: {}, now: ctx.now };
  const model: LoggedModelGateway =
    ctx.mode === "offline"
      ? new ScriptedModelGateway({ script: scenario.script, resolve: (v) => resolveRefs(v, refs), now: clock.now })
      : new RecordingModelGateway({ inner: ctx.deps.model!, now: clock.now });
  const db = Db.memory();
  const home = mkdtempSync(join(tmpdir(), "teambot-eval-"));
  const env: ScenarioEnv = {
    mode: ctx.mode,
    scenario,
    db,
    bus: new EventLog(db, { now: clock.now }),
    model,
    home,
    resourcesDir: ctx.resourcesDir,
    fixturesDir: ctx.fixturesDir,
    now: clock.now,
  };
  const base = { id: scenario.id, family: scenario.family, kind: scenario.kind, title: scenario.title, locale: scenario.locale, tags: scenario.tags };
  const events: TeamBotEvent[] = [];
  const stepErrors: string[] = [];
  const fixtureCalls: Record<string, number> = {};
  const judgeModel = ctx.mode === "live" ? new RecordingModelGateway({ inner: ctx.deps.judgeModel ?? ctx.deps.model!, now: clock.now }) : model;
  let svc: EvalServices | undefined;
  let unsubscribe: (() => void) | undefined;
  let fatal: string | undefined;

  const finish = (r: Omit<ScenarioResult, keyof typeof base | "usage" | "durationMs" | "unmatched" | "stepErrors">): ScenarioResult => ({
    ...base,
    ...r,
    stepErrors,
    unmatched: model.unmatched(),
    usage: judgeModel === model ? usageOf(model) : addUsage(usageOf(model), usageOf(judgeModel)),
    durationMs: Date.now() - started,
  });

  try {
    svc = await buildServices(ctx.deps.services, env, ctx.timeoutMs);
    const missing = requiredServices(scenario).filter((n) => !svc![n]);
    if (missing.length) return finish({ status: "skipped", score: 0, checks: [], skipReason: `missing services: ${missing.join(", ")}`, missingServices: missing });
    unsubscribe = svc.bus.subscribe((e) => events.push(e));

    const models = await agentModels(ctx.mode, model, ctx.deps);
    const agents: AgentDefinition[] = [];
    for (const f of scenario.agents) {
      const def = agentFromFixture(f, models, refs.agentIds, clock.now);
      const saved = svc.agents ? svc.agents.upsert(def) : def;
      refs.agentIds[f.slug] = saved.id;
      agents.push(saved);
    }
    if (svc.tools && scenario.tools.length) {
      registerFixtureTools(svc.tools, resolveRefs(scenario.tools, refs) as Scenario["tools"], (id) => {
        fixtureCalls[id] = (fixtureCalls[id] ?? 0) + 1;
      });
    }
    for (const id of scenario.skills) {
      const res = await within("skills.install", ctx.timeoutMs, svc.skills!.install({ kind: "file", ref: skillFixturePath(ctx.fixturesDir, id) }));
      if (!res.meta) throw new Error(`fixture skill ${id} was not installed (scan verdict ${res.scan.verdict})`);
    }

    const stepCtx: StepContext = { refs, events, agents, fixturesDir: ctx.fixturesDir, timeoutMs: ctx.timeoutMs, clock };
    const exec = async (phase: "setup" | "act", steps: Step[]): Promise<boolean> => {
      for (const [i, step] of steps.entries()) {
        try {
          const value = await runStep(step, svc!, stepCtx);
          if (step.as) refs.vars[step.as] = value;
          if (step.expectError) stepErrors.push(`${phase}[${i}] ${step.do}: expected an error, got none`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (step.expectError) {
            if (step.as) refs.vars[step.as] = { error: msg };
            continue;
          }
          stepErrors.push(`${phase}[${i}] ${step.do}: ${short(msg, 300)}`);
          return false;
        }
      }
      return true;
    };

    if (!(await exec("setup", scenario.setup))) fatal = "setup failed";
    const actIndex = events.length;
    const fixtureCallsAtAct = { ...fixtureCalls };
    if (!fatal && !(await exec("act", scenario.act))) fatal = "act step failed";

    const obs: Observation = {
      mode: ctx.mode,
      scenario,
      events: [...events],
      actIndex,
      vars: refs.vars,
      stepErrors,
      tasks: svc.orchestrator?.listTasks() ?? [],
      changes: svc.ledger?.list() ?? [],
      agentIds: refs.agentIds,
      agents,
      modelCalls: model.calls(),
      fixtureCalls: { ...fixtureCalls },
      fixtureCallsAtAct,
      now: ctx.now,
    };
    const judge: Judge = createJudge({ model: judgeModel, ...(ctx.deps.promptsDir ? { promptsDir: ctx.deps.promptsDir } : {}) });
    const checks = await runChecks(obs, { judge });
    if (checks.length === 0 && !fatal && stepErrors.length === 0) return finish({ status: "skipped", score: 0, checks, skipReason: `no checks apply in ${ctx.mode} mode` });
    const total = checks.reduce((s, c) => s + c.weight, 0);
    const score = total ? Math.round((checks.reduce((s, c) => s + (c.pass ? c.weight : 0), 0) / total) * 1000) / 1000 : 0;
    const ok = checks.every((c) => c.pass || !c.critical) && stepErrors.length === 0;
    return finish({ status: fatal ? "error" : ok ? "passed" : "failed", score, checks, ...(fatal ? { error: `${fatal}: ${stepErrors.at(-1) ?? ""}` } : {}) });
  } catch (err) {
    return finish({ status: "error", score: 0, checks: [], error: short(err instanceof Error ? err.message : String(err), 400) });
  } finally {
    unsubscribe?.();
    try {
      if (svc?.close) await within("services close", ctx.timeoutMs, svc.close());
    } catch {
      // a failing or hanging close must not hide the scenario result
    }
    try {
      db.close();
    } catch {
      // services may already have closed the shared in-memory db
    }
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows keeps files locked while a service still holds them; a leftover temp dir must not fail the run
    }
  }
}

export function selectScenarios(all: ScenarioInput[], filter: RunEvalsDeps["filter"]): Scenario[] {
  const parsed = all.map((s) => Scenario.parse(s));
  const ids = new Set<string>();
  for (const s of parsed) {
    if (ids.has(s.id)) throw new Error(`duplicate scenario id ${s.id}`);
    ids.add(s.id);
  }
  return parsed.filter(
    (s) =>
      (!filter?.families?.length || filter.families.includes(s.family)) &&
      (!filter?.ids?.length || filter.ids.includes(s.id)) &&
      (!filter?.tags?.length || filter.tags.some((t) => s.tags.includes(t))),
  );
}

/**
 * Runs fn over items with n workers. When one call throws, no worker takes a new item; the calls already running
 * finish, and then the first error is thrown.
 */
export async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const workers = Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), Math.max(1, items.length)) : 1;
  const out = new Array<R>(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;
  const worker = async () => {
    while (!failure && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!);
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: workers }, worker));
  if (failure) throw failure.error;
  return out;
}

async function reportModels(mode: Mode, deps: RunEvalsDeps): Promise<Record<string, string>> {
  if (mode === "offline" || !deps.model) return { act: "scripted:act", critic: "scripted-critic:critic" };
  const out: Record<string, string> = {};
  for (const role of ["plan", "act", "critic", "cheap", "embedding"] as ModelRole[]) {
    try {
      out[role] = await deps.model.resolve(role);
    } catch {
      out[role] = "unavailable";
    }
  }
  return out;
}

/**
 * Runs the eval suite against the services `deps.services` builds, scores every scenario, computes the
 * family metrics against the thresholds and (optionally) a baseline, and writes the reports.
 */
export async function runEvals(deps: RunEvalsDeps): Promise<EvalReport> {
  const mode = deps.mode ?? "offline";
  if (mode === "live" && !deps.model) throw new Error("live mode needs deps.model (the real ModelGateway)");
  const now = deps.now ?? systemClock;
  const startedAt = now().toISOString();
  const started = Date.now();
  const thresholds = deps.thresholds ?? loadThresholds();
  const scenarios = selectScenarios(deps.scenarios ?? builtinScenarios(), deps.filter);
  if (scenarios.length === 0) throw new Error(`no scenarios to run (filter ${JSON.stringify(deps.filter ?? {})} matches nothing)`);
  const ctx: RunCtx = {
    mode,
    deps,
    timeoutMs: deps.timeoutMs ?? (mode === "live" ? 600_000 : 15_000),
    fixturesDir: deps.fixturesDir ?? DEFAULT_FIXTURES_DIR,
    resourcesDir: deps.resourcesDir ?? DEFAULT_RESOURCES_DIR,
    now,
  };
  const results = await pool(scenarios, deps.concurrency ?? 1, async (s) => {
    const r = await runScenario(s, ctx);
    deps.onScenario?.(r);
    deps.bus?.publish({ type: "system", data: { level: r.status === "passed" || r.status === "skipped" ? "info" : "warn", message: `eval ${r.id}: ${r.status} (${r.score})` } });
    return r;
  });
  const { metrics, regressions } = computeMetrics(results, mode, thresholds, deps.baseline);
  const usage = results.reduce((u, r) => addUsage(u, r.usage), EMPTY_USAGE());
  const summary = {
    total: results.length,
    passed: results.filter((r) => r.status === "passed").length,
    failed: results.filter((r) => r.status === "failed").length,
    errors: results.filter((r) => r.status === "error").length,
    skipped: results.filter((r) => r.status === "skipped").length,
  };
  const unwired = deps.requireAll ? results.filter((r) => r.missingServices?.length) : [];
  const report = EvalReport.parse({
    version: 1,
    runId: `eval_${startedAt.replace(/[:.]/g, "-")}_${mode}`,
    mode,
    startedAt,
    finishedAt: now().toISOString(),
    durationMs: Date.now() - started,
    models: await reportModels(mode, deps),
    pass: metrics.every((m) => m.pass !== false) && regressions.length === 0 && summary.errors === 0 && unwired.length === 0,
    summary,
    families: familySummary(results),
    metrics,
    regressions,
    usage,
    scenarios: results,
  });
  const filtered = !!(deps.filter?.families?.length || deps.filter?.ids?.length || deps.filter?.tags?.length);
  if (deps.reportDir) writeReport(deps.reportDir, report, { latest: !filtered, ...(deps.keepReports !== undefined ? { keep: deps.keepReports } : {}) });
  return report;
}
