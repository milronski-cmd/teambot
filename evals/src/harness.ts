import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentDefinition, EventBus, ModelChoice, ModelGateway, ModelRole, TeamBotEvent } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { runChecks, type Judge } from "./checks.ts";
import { agentFromFixture, DEFAULT_FIXTURES_DIR, registerFixtureTools, skillFixturePath } from "./fixtures.ts";
import { createJudge } from "./judge.ts";
import { computeMetrics, familySummary, loadThresholds } from "./metrics.ts";
import { RecordingModelGateway, ScriptedModelGateway, type LoggedModelGateway } from "./model.ts";
import { resolveRefs, type RefContext } from "./refs.ts";
import { writeReport } from "./report.ts";
import { builtinScenarios } from "./scenarios/index.ts";
import type { EvalServices, Observation, ScenarioEnv, ServicesFactory } from "./services.ts";
import { runStep, type StepContext } from "./steps.ts";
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
  /** Builds the services under test for one scenario from a fresh environment (db, bus, model, temp home). */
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
  /** Write the JSON report here (omit to skip writing). */
  reportDir?: string;
  /** Per waiting step; default 15 s offline, 10 min live. */
  timeoutMs?: number;
  concurrency?: number;
  /** Live mode: model for the fixture agents (default: whatever the gateway resolves for "act"). */
  agentModel?: ModelChoice;
  /** Live mode: critic model for the fixture agents (default: gateway's "critic"). */
  criticModel?: string;
  fixturesDir?: string;
  promptsDir?: string;
  /** Optional: progress goes out as system events (dashboard). */
  bus?: EventBus;
  onScenario?: (r: ScenarioResult) => void;
  now?: () => Date;
}

const EMPTY_USAGE = (): UsageTotals => ({ inputTokens: 0, outputTokens: 0, costUsd: 0, calls: 0 });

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

const ORCHESTRATED: Step["do"][] = ["submit", "chat", "goalUpsert", "kpiReading"];

/** Services a scenario cannot run without, declared plus implied by its steps and fixtures. */
export function requiredServices(s: Scenario): ServiceName[] {
  const need = new Set<ServiceName>(s.requires);
  const steps = [...s.setup, ...s.act];
  if (steps.some((x) => ORCHESTRATED.includes(x.do))) need.add("orchestrator");
  if (steps.some((x) => x.do === "submit" || x.do === "chat") && s.agents.length) need.add("agents");
  if (steps.some((x) => x.do === "submit" || x.do === "chat") && s.tools.length) need.add("tools");
  if (steps.some((x) => x.do === "deliberate")) need.add("council");
  if (steps.some((x) => ["proposeChange", "markApplied", "evaluateChange"].includes(x.do))) need.add("ledger");
  if (steps.some((x) => x.do.startsWith("memory"))) need.add("memory");
  if (s.skills.length || steps.some((x) => x.do.startsWith("skill"))) need.add("skills");
  return [...need];
}

interface RunCtx {
  mode: Mode;
  deps: RunEvalsDeps;
  timeoutMs: number;
  fixturesDir: string;
  now: () => Date;
}

async function agentModels(mode: Mode, model: LoggedModelGateway, deps: RunEvalsDeps): Promise<{ agent: ModelChoice; critic?: string }> {
  if (model instanceof ScriptedModelGateway) return { agent: { primary: model.modelFor("act"), fallback: [], pauseInsteadOfWeakerFallback: false }, critic: model.modelFor("critic") };
  const primary = deps.agentModel ?? { primary: await model.resolve("act"), fallback: [], pauseInsteadOfWeakerFallback: false };
  const critic = deps.criticModel ?? (await model.resolve("critic").catch(() => undefined));
  return mode === "live" && critic ? { agent: primary, critic } : { agent: primary };
}

/** Runs one scenario in a fresh environment and scores it. Never throws. */
export async function runScenario(scenario: Scenario, ctx: RunCtx): Promise<ScenarioResult> {
  const started = Date.now();
  const refs: RefContext = { vars: {}, agentIds: {}, now: ctx.now };
  const model: LoggedModelGateway =
    ctx.mode === "offline"
      ? new ScriptedModelGateway({ script: scenario.script, resolve: (v) => resolveRefs(v, refs) })
      : new RecordingModelGateway({ inner: ctx.deps.model! });
  const db = Db.memory();
  const home = mkdtempSync(join(tmpdir(), "teambot-eval-"));
  const env: ScenarioEnv = { mode: ctx.mode, scenario, db, bus: new EventLog(db), model, home, fixturesDir: ctx.fixturesDir, now: ctx.now };
  const base = { id: scenario.id, family: scenario.family, kind: scenario.kind, title: scenario.title, locale: scenario.locale, tags: scenario.tags };
  const events: TeamBotEvent[] = [];
  const stepErrors: string[] = [];
  let svc: EvalServices | undefined;
  let unsubscribe: (() => void) | undefined;
  let fatal: string | undefined;

  const finish = (r: Omit<ScenarioResult, keyof typeof base | "usage" | "durationMs" | "unmatched" | "stepErrors">): ScenarioResult => ({
    ...base,
    ...r,
    stepErrors,
    unmatched: model.unmatched(),
    usage: usageOf(model),
    durationMs: Date.now() - started,
  });

  try {
    svc = await ctx.deps.services(env);
    const missing = requiredServices(scenario).filter((n) => !svc![n]);
    if (missing.length) return finish({ status: "skipped", score: 0, checks: [], skipReason: `missing services: ${missing.join(", ")}` });
    unsubscribe = svc.bus.subscribe((e) => events.push(e));

    const models = await agentModels(ctx.mode, model, ctx.deps);
    const agents: AgentDefinition[] = [];
    for (const f of scenario.agents) {
      const def = agentFromFixture(f, models, refs.agentIds);
      const saved = svc.agents ? svc.agents.upsert(def) : def;
      refs.agentIds[f.slug] = saved.id;
      agents.push(saved);
    }
    if (svc.tools && scenario.tools.length) registerFixtureTools(svc.tools, resolveRefs(scenario.tools, refs) as Scenario["tools"]);
    for (const id of scenario.skills) {
      const res = await svc.skills!.install({ kind: "file", ref: skillFixturePath(ctx.fixturesDir, id) });
      if (!res.meta) throw new Error(`fixture skill ${id} was not installed (scan verdict ${res.scan.verdict})`);
    }

    const stepCtx: StepContext = { refs, events, agents, fixturesDir: ctx.fixturesDir, timeoutMs: ctx.timeoutMs };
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
    };
    const judgeModel = ctx.mode === "live" ? (ctx.deps.judgeModel ?? ctx.deps.model) : model;
    const judge: Judge | undefined = judgeModel ? createJudge({ model: judgeModel, ...(ctx.deps.promptsDir ? { promptsDir: ctx.deps.promptsDir } : {}) }) : undefined;
    const checks = await runChecks(obs, judge ? { judge } : {});
    const total = checks.reduce((s, c) => s + c.weight, 0);
    const score = total ? Math.round((checks.reduce((s, c) => s + (c.pass ? c.weight : 0), 0) / total) * 1000) / 1000 : 0;
    const ok = checks.every((c) => c.pass || !c.critical) && stepErrors.length === 0;
    return finish({ status: fatal ? "error" : ok ? "passed" : "failed", score, checks, ...(fatal ? { error: `${fatal}: ${stepErrors.at(-1) ?? ""}` } : {}) });
  } catch (err) {
    return finish({ status: "error", score: 0, checks: [], error: short(err instanceof Error ? err.message : String(err), 400) });
  } finally {
    unsubscribe?.();
    try {
      await svc?.close?.();
    } catch {
      // a failing close must not hide the scenario result
    }
    try {
      db.close();
    } catch {
      // services may already have closed the shared in-memory db
    }
    rmSync(home, { recursive: true, force: true });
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

async function pool<T, R>(items: T[], n: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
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
 * family metrics against the thresholds and (optionally) a baseline, and writes the JSON report.
 */
export async function runEvals(deps: RunEvalsDeps): Promise<EvalReport> {
  const mode = deps.mode ?? "offline";
  if (mode === "live" && !deps.model) throw new Error("live mode needs deps.model (the real ModelGateway)");
  const now = deps.now ?? (() => new Date());
  const startedAt = now().toISOString();
  const started = Date.now();
  const thresholds = deps.thresholds ?? loadThresholds();
  const scenarios = selectScenarios(deps.scenarios ?? builtinScenarios(), deps.filter);
  const ctx: RunCtx = {
    mode,
    deps,
    timeoutMs: deps.timeoutMs ?? (mode === "live" ? 600_000 : 15_000),
    fixturesDir: deps.fixturesDir ?? DEFAULT_FIXTURES_DIR,
    now,
  };
  const results = await pool(scenarios, deps.concurrency ?? 1, async (s) => {
    const r = await runScenario(s, ctx);
    deps.onScenario?.(r);
    deps.bus?.publish({ type: "system", data: { level: r.status === "passed" || r.status === "skipped" ? "info" : "warn", message: `eval ${r.id}: ${r.status} (${r.score})` } });
    return r;
  });
  const { metrics, regressions } = computeMetrics(results, mode, thresholds, deps.baseline);
  const usage = results.reduce((u, r) => ({ inputTokens: u.inputTokens + r.usage.inputTokens, outputTokens: u.outputTokens + r.usage.outputTokens, costUsd: u.costUsd + r.usage.costUsd, calls: u.calls + r.usage.calls }), EMPTY_USAGE());
  const summary = {
    total: results.length,
    passed: results.filter((r) => r.status === "passed").length,
    failed: results.filter((r) => r.status === "failed").length,
    errors: results.filter((r) => r.status === "error").length,
    skipped: results.filter((r) => r.status === "skipped").length,
  };
  const report = EvalReport.parse({
    version: 1,
    runId: `eval_${startedAt.replace(/[:.]/g, "-")}_${mode}`,
    mode,
    startedAt,
    finishedAt: now().toISOString(),
    durationMs: Date.now() - started,
    models: await reportModels(mode, deps),
    pass: metrics.every((m) => m.pass !== false) && regressions.length === 0 && summary.errors === 0,
    summary,
    families: familySummary(results),
    metrics,
    regressions,
    usage,
    scenarios: results,
  });
  if (deps.reportDir) writeReport(deps.reportDir, report);
  return report;
}
