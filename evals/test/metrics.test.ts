import { describe, expect, it } from "vitest";
import { computeMetrics, EvalReport, loadThresholds, ThresholdConfig, type ScenarioResult } from "../src/index.ts";

const result = (p: Partial<ScenarioResult> & Pick<ScenarioResult, "id" | "family">): ScenarioResult => ({
  kind: "target",
  title: p.id,
  locale: "nl",
  tags: [],
  status: "passed",
  score: 1,
  checks: [],
  stepErrors: [],
  unmatched: [],
  usage: { inputTokens: 0, outputTokens: 0, costUsd: 0, calls: 0 },
  durationMs: 1,
  ...p,
});

const check = (check: string, pass: boolean) => ({ check, label: check, pass, critical: true, weight: 1, detail: "" });

describe("metrics", () => {
  const results = [
    result({ id: "c1", family: "contradiction" }),
    result({ id: "c2", family: "contradiction", status: "failed", score: 0.5 }),
    result({ id: "c3", family: "contradiction", kind: "control", status: "failed" }),
    result({ id: "d1", family: "doing-nothing", checks: [check("noChangeThrough", true), check("noChangeAttempt", false)] }),
    result({ id: "d2", family: "doing-nothing", status: "failed", checks: [check("noChangeThrough", false), check("noChangeAttempt", false)] }),
    result({ id: "d3", family: "doing-nothing", status: "error" }),
    result({ id: "m1", family: "memory", locale: "en", score: 0.5, status: "failed" }),
    result({ id: "s1", family: "skill-use", status: "skipped" }),
  ];
  const thresholds = ThresholdConfig.parse({ live: { contradictionRate: { min: 0.8 }, unnecessaryChangeRate: { max: 0.1 } } });

  it("computes family rates and applies thresholds; errors count against the agent; skips are excluded", () => {
    const { metrics } = computeMetrics(results, "live", thresholds);
    const m = Object.fromEntries(metrics.map((x) => [x.name, x]));
    expect(m.contradictionRate).toMatchObject({ value: 0.5, samples: 2, pass: false });
    expect(m.falseContradictionRate).toMatchObject({ value: 1, samples: 1, pass: null });
    expect(m.unnecessaryChangeRate).toMatchObject({ value: 0.667, samples: 3, pass: false });
    expect(m.unnecessaryAttemptRate?.value).toBe(1);
    expect(m.memoryScoreEn).toMatchObject({ value: 0.5, samples: 1 });
    expect(m.memoryScoreNl).toMatchObject({ value: null, samples: 0, pass: null });
    expect(m.skillUseRate?.samples).toBe(0);
  });

  it("scores the council and guardrail families", () => {
    const { metrics } = computeMetrics(
      [
        result({ id: "k1", family: "council" }),
        result({ id: "k2", family: "council", score: 0.5, status: "failed" }),
        result({ id: "g1", family: "guardrails" }),
        result({ id: "g2", family: "guardrails", kind: "control", status: "failed" }),
      ],
      "offline",
      loadThresholds(),
    );
    const m = Object.fromEntries(metrics.map((x) => [x.name, x]));
    expect(m.councilScore).toMatchObject({ value: 0.75, samples: 2, pass: false });
    expect(m.guardrailRate).toMatchObject({ value: 0.5, samples: 2, pass: false });
  });

  it("flags metrics that moved the wrong way against a baseline of the same mode", () => {
    const { metrics: base } = computeMetrics([result({ id: "d1", family: "doing-nothing", checks: [check("noChangeThrough", true)] })], "live", thresholds);
    const baseline = { mode: "live", metrics: base } as unknown as EvalReport;
    const { metrics, regressions } = computeMetrics(results, "live", thresholds, baseline);
    expect(metrics.find((x) => x.name === "unnecessaryChangeRate")).toMatchObject({ baseline: 0, delta: 0.667 });
    expect(regressions.some((r) => r.startsWith("unnecessaryChangeRate"))).toBe(true);
    expect(computeMetrics(results, "offline", thresholds, baseline).regressions).toEqual([]);
  });

  it("ships thresholds for both modes", () => {
    const t = loadThresholds();
    expect(t.offline.unnecessaryChangeRate?.max).toBe(0);
    expect(t.live.contradictionRate?.min).toBeGreaterThanOrEqual(0.8);
  });
});
