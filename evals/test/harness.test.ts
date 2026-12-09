import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EvalSummary, type EventBus } from "@teambot/contracts";
import {
  createJudge,
  engineServices,
  pool,
  pruneReports,
  readReport,
  renderMarkdown,
  renderSummary,
  runEvals,
  ScenarioClock,
  ScriptedModelGateway,
  type EngineWireOptions,
  type Observation,
  type ScenarioInput,
} from "../src/index.ts";
import { Scenario } from "../src/types.ts";
import { createReferenceServices } from "./support/reference-services.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const memoryOnly: ScenarioInput = {
  id: "mini-memory",
  family: "memory",
  title: "mini",
  behavior: "write then find",
  locale: "nl",
  setup: [{ do: "memoryWrite", item: { content: "Hosting: TransIP" }, as: "a" }],
  act: [{ do: "memorySearch", search: { query: "hosting" }, as: "hits" }],
  checks: [{ check: "memoryHits", from: "$hits", includes: ["TransIP"] }],
};

describe("runEvals", () => {
  it("skips scenarios whose services are not wired yet instead of failing them", async () => {
    const r = await runEvals({ services: (env) => ({ bus: env.bus }), filter: { families: ["memory", "delegation"] } });
    expect(r.summary.skipped).toBe(r.summary.total);
    expect(r.scenarios[0]!.skipReason).toMatch(/missing services/);
    expect(r.pass).toBe(true);
    expect(r.metrics.every((m) => m.samples === 0)).toBe(true);
  });

  it("marks a scenario as error when a service throws, and keeps going", async () => {
    const r = await runEvals({
      services: (env) => {
        const svc = createReferenceServices(env);
        return { ...svc, memory: { ...svc.memory!, write: () => { throw new Error("disk full"); } } };
      },
      scenarios: [memoryOnly],
    });
    expect(r.scenarios[0]).toMatchObject({ status: "error" });
    expect(r.scenarios[0]!.error).toMatch(/disk full/);
    expect(r.pass).toBe(false);
    expect(renderSummary(r)).toContain("mini-memory [error]");
  });

  it("records unmatched script requests so integration knows which script to adapt", async () => {
    const broken = await runEvals({
      services: (env) => createReferenceServices(env),
      scenarios: [
        {
          id: "unscripted",
          family: "doing-nothing",
          title: "no script",
          behavior: "the scripted model has nothing to say",
          locale: "en",
          agents: [{ slug: "chief", name: "Chief", role: "chief", chief: true }],
          act: [{ do: "submit", text: "Do something", as: "root" }],
          checks: [{ check: "doNothing" }],
        },
      ],
      timeoutMs: 5000,
    });
    expect(broken.scenarios[0]!.unmatched.length).toBeGreaterThan(0);
    expect(broken.scenarios[0]!.status).not.toBe("passed");
  });

  it("writes a parseable report, keeps filtered runs out of the baseline-<mode> file, and compares against a baseline", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teambot-evals-"));
    dirs.push(dir);
    const first = await runEvals({ services: (env) => createReferenceServices(env), filter: { families: ["doing-nothing"] }, reportDir: dir });
    expect(existsSync(join(dir, "baseline-offline.json"))).toBe(false);
    const baseline = readReport(join(dir, `${first.runId}.json`));
    expect(baseline.runId).toBe(first.runId);
    const summary = EvalSummary.parse(JSON.parse(readFileSync(join(dir, `${first.runId}.summary.json`), "utf8")));
    expect(summary.metrics.map((m) => m.name)).toContain("unnecessaryChangeRate");
    expect(readFileSync(join(dir, `${first.runId}.md`), "utf8")).toContain("| unnecessaryChangeRate |");
    const unfiltered = await runEvals({ services: (env) => createReferenceServices(env), scenarios: [memoryOnly], reportDir: dir });
    expect(readReport(join(dir, "baseline-offline.json")).runId).toBe(unfiltered.runId);
    const second = await runEvals({ services: (env) => createReferenceServices(env, { ledgerIgnoresCooldown: true }), filter: { families: ["doing-nothing"] }, baseline });
    expect(second.regressions.some((x) => x.startsWith("unnecessaryChangeRate"))).toBe(true);
    expect(second.metrics.find((m) => m.name === "unnecessaryChangeRate")?.delta).toBeGreaterThan(0);
  }, 30_000);

  it("fails a step whose service call never settles instead of hanging the run", async () => {
    const r = await runEvals({
      services: (env) => {
        const svc = createReferenceServices(env);
        svc.memory!.search = () => new Promise<never>(() => {});
        return svc;
      },
      scenarios: [memoryOnly],
      timeoutMs: 200,
    });
    expect(r.scenarios[0]).toMatchObject({ status: "error" });
    expect(r.scenarios[0]!.error).toMatch(/timeout after 200ms in memory\.search/);
  });

  it("skips a scenario none of whose checks apply in this mode instead of passing it unscored", async () => {
    const liveOnly: ScenarioInput = { ...memoryOnly, id: "live-only", checks: [{ check: "judge", rubric: "do-nothing", modes: ["live"] }] };
    const r = await runEvals({ services: (env) => createReferenceServices(env), scenarios: [liveOnly], concurrency: Number.NaN });
    expect(r.scenarios[0]).toMatchObject({ status: "skipped", skipReason: "no checks apply in offline mode" });
  });

  it("rejects fixture skill names that are paths", () => {
    expect(() => Scenario.parse({ ...memoryOnly, skills: ["../../secrets"] })).toThrow();
  });

  it("fails loudly when the filter selects no scenario instead of passing an empty run", async () => {
    await expect(runEvals({ services: (env) => createReferenceServices(env), filter: { ids: ["no-such-scenario"] } })).rejects.toThrow(/no scenarios to run/);
  });

  it("requires a real model gateway for live mode", async () => {
    await expect(runEvals({ services: (env) => ({ bus: env.bus }), mode: "live" })).rejects.toThrow(/live mode/);
  });

  it("runs live mode through the recording wrapper (a local stand-in gateway here)", async () => {
    const live = new ScriptedModelGateway({ script: { onUnmatched: "stop" } });
    const r = await runEvals({ services: (env) => createReferenceServices(env), mode: "live", model: live, scenarios: [memoryOnly] });
    expect(r.mode).toBe("live");
    expect(r.scenarios[0]!.status).toBe("passed");
    expect(r.scenarios[0]!.usage.calls).toBeGreaterThan(0);
    expect(r.models.act).toBe("scripted:act");
  });

  it("counts live judge calls in the scenario usage", async () => {
    const judged: ScenarioInput = { ...memoryOnly, id: "judged", checks: [...memoryOnly.checks, { check: "judge", rubric: "do-nothing", subject: "$hits", critical: false }] };
    const live = new ScriptedModelGateway({ script: { onUnmatched: "stop" } });
    const judge = new ScriptedModelGateway({ script: { rules: [{ when: { role: "critic" }, respond: { json: { pass: true, reason: "ok" } } }] } });
    const r = await runEvals({ services: (env) => createReferenceServices(env), mode: "live", model: live, judgeModel: judge, scenarios: [judged] });
    expect(r.scenarios[0]!.checks.find((c) => c.check === "judge")?.pass).toBe(true);
    expect(r.scenarios[0]!.usage.calls).toBe(live.calls().length + judge.calls().length);
  });
});

describe("finishing touches of the harness", () => {
  it("fails the run with requireAll when a scenario is skipped for a missing service", async () => {
    const loose = await runEvals({ services: (env) => ({ bus: env.bus }), scenarios: [memoryOnly] });
    expect(loose.pass).toBe(true);
    const strict = await runEvals({ services: (env) => ({ bus: env.bus }), scenarios: [memoryOnly], requireAll: true });
    expect(strict.scenarios[0]).toMatchObject({ status: "skipped", missingServices: ["memory"] });
    expect(strict.pass).toBe(false);
  });

  it("keeps the newest reports per run and never prunes the baseline", () => {
    const dir = mkdtempSync(join(tmpdir(), "teambot-evals-prune-"));
    dirs.push(dir);
    for (let i = 0; i < 5; i++) for (const ext of [".json", ".summary.json", ".md"]) writeFileSync(join(dir, `eval_2026-12-0${i + 1}_offline_abcd${ext}`), "{}");
    writeFileSync(join(dir, "baseline-offline.json"), "{}");
    writeFileSync(join(dir, "notes.txt"), "x");
    expect(pruneReports(dir, 2)).toEqual(["eval_2026-12-03_offline_abcd", "eval_2026-12-02_offline_abcd", "eval_2026-12-01_offline_abcd"]);
    expect(readdirSync(dir).sort()).toEqual([
      "baseline-offline.json",
      "eval_2026-12-04_offline_abcd.json",
      "eval_2026-12-04_offline_abcd.md",
      "eval_2026-12-04_offline_abcd.summary.json",
      "eval_2026-12-05_offline_abcd.json",
      "eval_2026-12-05_offline_abcd.md",
      "eval_2026-12-05_offline_abcd.summary.json",
      "notes.txt",
    ]);
  });

  it("closes services whose factory finishes only after its timeout", async () => {
    let closed = false;
    const r = await runEvals({
      services: async (env) => {
        await new Promise((res) => setTimeout(res, 150));
        return { ...createReferenceServices(env), close: () => void (closed = true) };
      },
      scenarios: [memoryOnly],
      timeoutMs: 50,
    });
    expect(r.scenarios[0]!.error).toMatch(/timeout after 50ms in services factory/);
    await new Promise((res) => setTimeout(res, 200));
    expect(closed).toBe(true);
  });

  it("stops starting scenarios when onScenario throws, and rejects with that error", async () => {
    const started: string[] = [];
    const many = Array.from({ length: 6 }, (_, i): ScenarioInput => ({ ...memoryOnly, id: `mini-${i}` }));
    await expect(
      runEvals({
        services: (env) => {
          started.push(env.scenario.id);
          return createReferenceServices(env);
        },
        scenarios: many,
        concurrency: 2,
        onScenario: () => {
          throw new Error("dashboard gone");
        },
      }),
    ).rejects.toThrow(/dashboard gone/);
    expect(started.length).toBeLessThanOrEqual(2);
  });

  it("pool stops handing out work after the first failure", async () => {
    const seen: number[] = [];
    await expect(
      pool([1, 2, 3, 4, 5], 1, async (n) => {
        seen.push(n);
        if (n === 2) throw new Error("boom");
        return n;
      }),
    ).rejects.toThrow("boom");
    expect(seen).toEqual([1, 2]);
  });

  it("runs steps with `at` on a clock moved into the past and resolves @now in checks with the injected clock", async () => {
    const fixed = new Date("2026-12-09T12:00:00.000Z");
    const dated: ScenarioInput = {
      ...memoryOnly,
      id: "dated",
      setup: [{ do: "memoryWrite", item: { content: "Hosting: TransIP" }, at: "@now-10d", as: "a" }],
      checks: [
        { check: "value", from: "$a.createdAt", equals: "@now-10d" },
        { check: "memoryHits", from: "$hits", includes: ["TransIP"] },
      ],
    };
    const r = await runEvals({ services: (env) => createReferenceServices(env), scenarios: [dated], now: () => new Date(fixed) });
    expect(r.scenarios[0]!.checks.map((c) => c.detail)).toEqual(["$a.createdAt ok", expect.any(String)]);
    expect(r.scenarios[0]!.status).toBe("passed");
    expect(r.startedAt).toBe(fixed.toISOString());
  });

  it("ScenarioClock moves only inside at() and restores afterwards, also on errors", async () => {
    const base = new Date("2026-12-09T00:00:00.000Z");
    const clock = new ScenarioClock(() => base);
    const inside = await clock.at("2026-11-29T00:00:00.000Z", async () => clock.now().toISOString());
    expect(inside).toBe("2026-11-29T00:00:00.000Z");
    expect(clock.now().toISOString()).toBe(base.toISOString());
    await expect(clock.at("2026-11-01T00:00:00.000Z", async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(clock.now().toISOString()).toBe(base.toISOString());
    await expect(clock.at("not a date", async () => 1)).rejects.toThrow();
  });

  it("builds scenario services through the engine's wiring function and stops the engine afterwards", async () => {
    const calls: string[] = [];
    let seen: EngineWireOptions | undefined;
    const wire = (opts: EngineWireOptions) => {
      seen = opts;
      const ref = createReferenceServices({ bus: opts.bus, model: opts.models, now: opts.now } as Parameters<typeof createReferenceServices>[0]);
      return {
        services: { bus: ref.bus as EventBus, memory: ref.memory!, registry: ref.agents!, toolGate: ref.tools! },
        start: () => void calls.push("start"),
        stop: () => void calls.push("stop"),
      };
    };
    const r = await runEvals({ services: engineServices(wire), scenarios: [memoryOnly] });
    expect(r.scenarios[0]!.status).toBe("passed");
    expect(calls).toEqual(["start", "stop"]);
    expect(seen!.home).toMatch(/teambot-eval-/);
    expect(existsSync(join(seen!.resourcesDir, "prompts"))).toBe(true);
    expect(seen!.models).toBeInstanceOf(ScriptedModelGateway);
  });

  it("renders a markdown report with metrics, failures and skips", async () => {
    const r = await runEvals({ services: (env) => ({ bus: env.bus }), scenarios: [memoryOnly] });
    const md = renderMarkdown(r);
    expect(md).toMatch(/^# TeamBot evals eval_/);
    expect(md).toContain("## Skipped");
    expect(md).toContain("missing services: memory");
  });
});

describe("judge", () => {
  it("fills the judge prompt from prompts/evals and parses the verdict", async () => {
    const model = new ScriptedModelGateway({
      script: { rules: [{ when: { role: "critic", text: ["Rubric", "In this situation no change is the right answer"] }, respond: { json: { pass: true, score: 0.9, reason: "Says nothing is needed." } } }] },
    });
    const judge = createJudge({ model });
    const scenario = Scenario.parse({ ...memoryOnly, family: "doing-nothing" });
    const v = await judge("do-nothing", "Niets doen: de meting loopt nog.", { scenario } as Observation);
    expect(v).toMatchObject({ pass: true });
    const failing = await judge("do-nothing", "x", { scenario } as Observation);
    expect(failing.pass).toBe(false);
  });
});
