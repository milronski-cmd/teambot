import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createJudge, readReport, renderSummary, runEvals, ScriptedModelGateway, type Observation, type ScenarioInput } from "../src/index.ts";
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

  it("writes a parseable report and a latest-<mode> baseline, and compares against it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "teambot-evals-"));
    dirs.push(dir);
    const first = await runEvals({ services: (env) => createReferenceServices(env), filter: { families: ["doing-nothing"] }, reportDir: dir });
    const baseline = readReport(join(dir, "latest-offline.json"));
    expect(baseline.runId).toBe(first.runId);
    const second = await runEvals({ services: (env) => createReferenceServices(env, { ledgerIgnoresCooldown: true }), filter: { families: ["doing-nothing"] }, baseline });
    expect(second.regressions.some((x) => x.startsWith("unnecessaryChangeRate"))).toBe(true);
    expect(second.metrics.find((m) => m.name === "unnecessaryChangeRate")?.delta).toBeGreaterThan(0);
  }, 30_000);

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
