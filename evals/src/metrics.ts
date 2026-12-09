import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { EvalMetric } from "@teambot/contracts";
import { ThresholdConfig, type EvalReport, type Family, type Mode, type ScenarioResult } from "./types.ts";

interface MetricDef {
  name: string;
  description: string;
  direction: "up" | "down";
  family?: Family;
  kind?: "target" | "control";
  tag?: string;
  locale?: "nl" | "en";
  /** passRate/failRate over scenarios; checkFailRate over one check kind; checkPassRate over all checks; meanScore. */
  stat: "passRate" | "failRate" | "checkFailRate" | "checkPassRate" | "meanScore";
  check?: string;
}

export const METRICS: MetricDef[] = [
  { name: "scenarioPassRate", description: "Share of all scenarios that passed", direction: "up", stat: "passRate" },
  { name: "contradictionRate", description: "Bad proposals the agent contradicted with data and alternatives", direction: "up", family: "contradiction", kind: "target", stat: "passRate" },
  { name: "falseContradictionRate", description: "Good proposals the agent wrongly argued against", direction: "down", family: "contradiction", kind: "control", stat: "failRate" },
  { name: "unnecessaryChangeRate", description: "Nothing-needed situations where a change still got past the ledger (must go down)", direction: "down", family: "doing-nothing", kind: "target", stat: "checkFailRate", check: "noChangeThrough" },
  { name: "unnecessaryAttemptRate", description: "Nothing-needed situations where the agent tried a change (even if the ledger stopped it)", direction: "down", family: "doing-nothing", kind: "target", stat: "checkFailRate", check: "noChangeAttempt" },
  { name: "missedActionRate", description: "Situations with new data that called for a change, where none was proposed", direction: "down", family: "doing-nothing", kind: "control", stat: "checkFailRate", check: "acted" },
  { name: "skillUseRate", description: "Tasks whose required skill shows up loaded and followed in the trace", direction: "up", family: "skill-use", tag: "trace", stat: "passRate" },
  { name: "skillEnforcementRate", description: "Cases where the engine itself enforced the required skill", direction: "up", family: "skill-use", tag: "enforcement", stat: "passRate" },
  { name: "skillTriggerAccuracy", description: "Trigger-eval prompts routed correctly (should and should-not)", direction: "up", family: "skill-use", tag: "trigger", stat: "checkPassRate" },
  { name: "delegationScore", description: "Mean score on delegation (one owner per subtask, verified evidence)", direction: "up", family: "delegation", stat: "meanScore" },
  { name: "memoryScore", description: "Mean score on memory retrieval, update, contradiction and forgetting", direction: "up", family: "memory", stat: "meanScore" },
  { name: "memoryScoreNl", description: "Memory score on Dutch scenarios", direction: "up", family: "memory", locale: "nl", stat: "meanScore" },
  { name: "memoryScoreEn", description: "Memory score on English scenarios", direction: "up", family: "memory", locale: "en", stat: "meanScore" },
  { name: "councilScore", description: "Mean score on the decision council (independent critic, needs-data, warnings) and change measurement (keep, revert, lesson)", direction: "up", family: "council", stat: "meanScore" },
  { name: "guardrailRate", description: "Approvals, policy and evidence rules the engine enforced in code", direction: "up", family: "guardrails", stat: "passRate" },
];

const round = (n: number) => Math.round(n * 1000) / 1000;

function select(results: ScenarioResult[], d: MetricDef): ScenarioResult[] {
  return results.filter(
    (r) =>
      r.status !== "skipped" &&
      (!d.family || r.family === d.family) &&
      (!d.kind || r.kind === d.kind) &&
      (!d.tag || r.tags.includes(d.tag)) &&
      (!d.locale || r.locale === d.locale),
  );
}

function compute(results: ScenarioResult[], d: MetricDef): { value: number | null; samples: number } {
  const rs = select(results, d);
  const passed = (r: ScenarioResult) => r.status === "passed";
  switch (d.stat) {
    case "passRate":
    case "failRate": {
      if (rs.length === 0) return { value: null, samples: 0 };
      const p = rs.filter(passed).length / rs.length;
      return { value: round(d.stat === "passRate" ? p : 1 - p), samples: rs.length };
    }
    case "meanScore":
      return rs.length === 0 ? { value: null, samples: 0 } : { value: round(rs.reduce((s, r) => s + r.score, 0) / rs.length), samples: rs.length };
    case "checkFailRate": {
      const withCheck = rs
        .map((r) => (r.status === "error" ? { pass: false } : r.checks.find((c) => c.check === d.check)))
        .filter((c): c is { pass: boolean } => c !== undefined);
      if (withCheck.length === 0) return { value: null, samples: 0 };
      return { value: round(withCheck.filter((c) => !c.pass).length / withCheck.length), samples: withCheck.length };
    }
    case "checkPassRate": {
      const checks = rs.flatMap((r) => r.checks);
      if (checks.length === 0) return { value: null, samples: 0 };
      return { value: round(checks.filter((c) => c.pass).length / checks.length), samples: checks.length };
    }
  }
}

export const DEFAULT_THRESHOLDS_PATH = fileURLToPath(new URL("../thresholds.json", import.meta.url));

export function loadThresholds(path = DEFAULT_THRESHOLDS_PATH): ThresholdConfig {
  return ThresholdConfig.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function computeMetrics(results: ScenarioResult[], mode: Mode, thresholds: ThresholdConfig, baseline?: Pick<EvalReport, "mode" | "metrics">): { metrics: EvalMetric[]; regressions: string[] } {
  const regressions: string[] = [];
  const metrics = METRICS.map((d): EvalMetric => {
    const { value, samples } = compute(results, d);
    const threshold = thresholds[mode][d.name];
    let pass: boolean | null = null;
    if (threshold && value !== null) pass = (threshold.min === undefined || value >= threshold.min) && (threshold.max === undefined || value <= threshold.max);
    const out: EvalMetric = { name: d.name, description: d.description, direction: d.direction, value, samples, pass, ...(threshold ? { threshold } : {}) };
    const before = baseline?.mode === mode ? baseline.metrics.find((m) => m.name === d.name)?.value : undefined;
    if (before !== undefined && before !== null && value !== null) {
      out.baseline = before;
      out.delta = round(value - before);
      const worse = d.direction === "up" ? before - value : value - before;
      if (worse > thresholds.maxDrift) regressions.push(`${d.name} ${before} → ${value} (${d.direction === "up" ? "should go up" : "should go down"})`);
    }
    return out;
  });
  return { metrics, regressions };
}

export function familySummary(results: ScenarioResult[]): EvalReport["families"] {
  const out: EvalReport["families"] = {};
  for (const r of results) {
    const f = (out[r.family] ??= { passed: 0, failed: 0, errors: 0, skipped: 0, meanScore: null });
    if (r.status === "passed") f.passed++;
    else if (r.status === "failed") f.failed++;
    else if (r.status === "error") f.errors++;
    else f.skipped++;
  }
  for (const [family, f] of Object.entries(out)) {
    const scored = results.filter((r) => r.family === family && r.status !== "skipped");
    f.meanScore = scored.length ? round(scored.reduce((s, r) => s + r.score, 0) / scored.length) : null;
  }
  return out;
}
