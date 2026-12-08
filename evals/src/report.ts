import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EvalReport } from "./types.ts";

/**
 * Writes `<runId>.json` and, unless `latest` is false, `latest-<mode>.json` (the baseline for the next run).
 * A filtered run must not become the baseline: its metrics cover a different set of scenarios.
 * Returns the run file path.
 */
export function writeReport(dir: string, report: EvalReport, opts: { latest?: boolean } = {}): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${report.runId}.json`);
  const json = `${JSON.stringify(report, null, 2)}\n`;
  writeFileSync(file, json);
  if (opts.latest !== false) writeFileSync(join(dir, `latest-${report.mode}.json`), json);
  return file;
}

export function readReport(file: string): EvalReport {
  return EvalReport.parse(JSON.parse(readFileSync(file, "utf8")));
}

const pct = (v: number | null) => (v === null ? "n/a" : `${Math.round(v * 1000) / 10}%`);

/** Plain-text summary for the CLI and CI logs. */
export function renderSummary(r: EvalReport): string {
  const lines = [
    `TeamBot evals (${r.mode}) ${r.pass ? "PASS" : "FAIL"}: ${r.summary.passed}/${r.summary.total} passed, ${r.summary.failed} failed, ${r.summary.errors} errors, ${r.summary.skipped} skipped, ${Math.round(r.durationMs / 100) / 10}s, $${r.usage.costUsd.toFixed(4)}`,
    "",
    "Metrics:",
  ];
  for (const m of r.metrics) {
    if (m.samples === 0) continue;
    const bar = m.threshold ? ` (${m.threshold.min !== undefined ? `>= ${pct(m.threshold.min)}` : ""}${m.threshold.max !== undefined ? `<= ${pct(m.threshold.max)}` : ""})` : "";
    const trend = m.delta !== undefined ? ` Δ ${m.delta >= 0 ? "+" : ""}${pct(m.delta)}` : "";
    const mark = m.pass === null ? "  " : m.pass ? "ok" : "!!";
    lines.push(`  ${mark} ${m.name} = ${pct(m.value)}${bar} n=${m.samples}${trend}`);
  }
  if (r.regressions.length) lines.push("", "Regressions against baseline:", ...r.regressions.map((x) => `  - ${x}`));
  const bad = r.scenarios.filter((s) => s.status === "failed" || s.status === "error");
  if (bad.length) {
    lines.push("", "Failed scenarios:");
    for (const s of bad) {
      lines.push(`  - ${s.id} [${s.status}]${s.error ? `: ${s.error}` : ""}`);
      for (const c of s.checks.filter((x) => !x.pass)) lines.push(`      ${c.critical ? "x" : "~"} ${c.label}: ${c.detail}`);
      for (const e of s.stepErrors) lines.push(`      step: ${e}`);
      for (const u of s.unmatched.slice(0, 3)) lines.push(`      script: ${u}`);
    }
  }
  const skipped = r.scenarios.filter((s) => s.status === "skipped");
  if (skipped.length) lines.push("", `Skipped: ${skipped.map((s) => `${s.id} (${s.skipReason})`).join(", ")}`);
  return lines.join("\n");
}
