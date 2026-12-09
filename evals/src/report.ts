import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EvalSummary } from "@teambot/contracts";
import { EvalReport, type Mode } from "./types.ts";

/** Reports kept in a report folder; older runs are deleted when a new one is written. */
export const DEFAULT_KEEP_REPORTS = 50;

/** The report of the last unfiltered run of a mode: the default baseline of the next run. Never pruned. */
export const baselineFile = (dir: string, mode: Mode): string => join(dir, `baseline-${mode}.json`);

const RUN_FILE = /^(eval_.+?)(\.summary\.json|\.json|\.md)$/;

/** The dashboard's view of a report (GET /evals/latest serves the newest one). */
export function toSummary(report: EvalReport): EvalSummary {
  return EvalSummary.parse(report);
}

export interface WriteReportOptions {
  /** false: do not make this run the next baseline (a filtered run covers other scenarios). Default true. */
  latest?: boolean;
  /** Runs to keep in the folder, newest first by run id; default DEFAULT_KEEP_REPORTS. */
  keep?: number;
}

/**
 * Writes `<runId>.json` (full report), `<runId>.summary.json` (EvalSummary) and `<runId>.md`, and unless `latest` is
 * false `baseline-<mode>.json`. Then deletes the files of all but the newest `keep` runs. Returns the run file path.
 */
export function writeReport(dir: string, report: EvalReport, opts: WriteReportOptions = {}): string {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${report.runId}.json`);
  const json = `${JSON.stringify(report, null, 2)}\n`;
  writeFileSync(file, json);
  writeFileSync(join(dir, `${report.runId}.summary.json`), `${JSON.stringify(toSummary(report), null, 2)}\n`);
  writeFileSync(join(dir, `${report.runId}.md`), renderMarkdown(report));
  if (opts.latest !== false) writeFileSync(baselineFile(dir, report.mode), json);
  pruneReports(dir, opts.keep ?? DEFAULT_KEEP_REPORTS);
  return file;
}

/** Deletes the files of all but the newest `keep` runs (run ids sort by start time). Returns the run ids removed. */
export function pruneReports(dir: string, keep = DEFAULT_KEEP_REPORTS): string[] {
  const byRun = new Map<string, string[]>();
  for (const name of readdirSync(dir)) {
    const m = RUN_FILE.exec(name);
    if (!m) continue;
    const files = byRun.get(m[1]!) ?? [];
    files.push(name);
    byRun.set(m[1]!, files);
  }
  const old = [...byRun.keys()].sort().reverse().slice(Math.max(0, keep));
  for (const runId of old) for (const name of byRun.get(runId)!) rmSync(join(dir, name), { force: true });
  return old;
}

export function readReport(file: string): EvalReport {
  return EvalReport.parse(JSON.parse(readFileSync(file, "utf8")));
}

const pct = (v: number | null) => (v === null ? "n/a" : `${Math.round(v * 1000) / 10}%`);

function thresholdText(t: { min?: number; max?: number } | undefined): string {
  if (!t) return "";
  return [t.min !== undefined ? `>= ${pct(t.min)}` : "", t.max !== undefined ? `<= ${pct(t.max)}` : ""].filter(Boolean).join(" ");
}

/** Plain-text summary for the CLI and CI logs. */
export function renderSummary(r: EvalReport): string {
  const lines = [
    `TeamBot evals (${r.mode}) ${r.pass ? "PASS" : "FAIL"}: ${r.summary.passed}/${r.summary.total} passed, ${r.summary.failed} failed, ${r.summary.errors} errors, ${r.summary.skipped} skipped, ${Math.round(r.durationMs / 100) / 10}s, $${r.usage.costUsd.toFixed(4)}`,
    "",
    "Metrics:",
  ];
  for (const m of r.metrics) {
    if (m.samples === 0) continue;
    const bar = m.threshold ? ` (${thresholdText(m.threshold)})` : "";
    const trend = m.delta !== undefined ? ` Δ ${m.delta >= 0 ? "+" : ""}${pct(m.delta)}` : "";
    const mark = m.pass === null ? "  " : m.pass ? "ok" : "!!";
    lines.push(`  ${mark} ${m.name} = ${pct(m.value)}${bar} n=${m.samples}${trend}`);
  }
  if (r.regressions.length) lines.push("", "Regressions:", ...r.regressions.map((x) => `  - ${x}`));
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

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");

/** Markdown version of the report (metrics table, failures, skips) for reading or attaching to a review. */
export function renderMarkdown(r: EvalReport): string {
  const lines = [
    `# TeamBot evals ${r.runId}`,
    "",
    `**${r.pass ? "PASS" : "FAIL"}** · mode ${r.mode} · ${r.summary.passed}/${r.summary.total} passed, ${r.summary.failed} failed, ${r.summary.errors} errors, ${r.summary.skipped} skipped · ${Math.round(r.durationMs / 100) / 10}s · $${r.usage.costUsd.toFixed(4)}`,
    "",
    "| Metric | Value | Threshold | n | Change | |",
    "|---|---|---|---|---|---|",
  ];
  for (const m of r.metrics) {
    if (m.samples === 0) continue;
    const trend = m.delta !== undefined ? `${m.delta >= 0 ? "+" : ""}${pct(m.delta)}` : "";
    lines.push(`| ${m.name} | ${pct(m.value)} | ${thresholdText(m.threshold)} | ${m.samples} | ${trend} | ${m.pass === null ? "" : m.pass ? "ok" : "**fail**"} |`);
  }
  if (r.regressions.length) lines.push("", "## Regressions", "", ...r.regressions.map((x) => `- ${cell(x)}`));
  const bad = r.scenarios.filter((s) => s.status === "failed" || s.status === "error");
  if (bad.length) {
    lines.push("", "## Failed scenarios");
    for (const s of bad) {
      lines.push("", `### ${s.id} (${s.status})`, "", cell(s.title));
      if (s.error) lines.push("", `Error: ${cell(s.error)}`);
      for (const c of s.checks.filter((x) => !x.pass)) lines.push(`- ${c.critical ? "critical" : "minor"}: ${cell(c.label)}: ${cell(c.detail)}`);
      for (const e of s.stepErrors) lines.push(`- step: ${cell(e)}`);
      for (const u of s.unmatched) lines.push(`- script: ${cell(u)}`);
    }
  }
  const skipped = r.scenarios.filter((s) => s.status === "skipped");
  if (skipped.length) lines.push("", "## Skipped", "", ...skipped.map((s) => `- ${s.id}: ${cell(s.skipReason ?? "")}`));
  return `${lines.join("\n")}\n`;
}
