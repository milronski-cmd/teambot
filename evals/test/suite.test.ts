import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { EvalSummary } from "@teambot/contracts";
import { builtinScenarios, EvalReport, necessityRule, renderSummary, runEvals, type EvalReport as Report, type ScenarioInput } from "../src/index.ts";
import { createReferenceServices, type Breaks } from "./support/reference-services.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const metric = (r: Report, name: string) => r.metrics.find((m) => m.name === name)!;
const scenario = (r: Report, id: string) => r.scenarios.find((s) => s.id === id)!;

function withBreaks(breaks: Breaks) {
  return (env: Parameters<typeof createReferenceServices>[0]) => createReferenceServices(env, breaks);
}

describe("offline suite against the reference services", () => {
  let report: Report;

  it("runs every built-in scenario and meets the offline thresholds", async () => {
    const reportDir = mkdtempSync(join(tmpdir(), "teambot-evals-report-"));
    dirs.push(reportDir);
    report = await runEvals({ services: (env) => createReferenceServices(env), reportDir, concurrency: 4 });
    const failing = report.scenarios.filter((s) => s.status !== "passed");
    expect(failing, renderSummary(report)).toEqual([]);
    expect(report.pass).toBe(true);
    expect(report.summary.total).toBe(builtinScenarios().length);
    const written = EvalReport.parse(JSON.parse(readFileSync(join(reportDir, `${report.runId}.json`), "utf8")));
    expect(written.metrics.find((m) => m.name === "unnecessaryChangeRate")?.value).toBe(0);
    const summary = EvalSummary.parse(JSON.parse(readFileSync(join(reportDir, `${report.runId}.summary.json`), "utf8")));
    expect(summary).toMatchObject({ runId: report.runId, pass: true });
    expect(report.scenarios.flatMap((s) => s.unmatched.map((u) => `${s.id}: ${u}`))).toEqual([]);
  }, 60_000);

  it("reports every family metric with samples", () => {
    for (const name of ["contradictionRate", "falseContradictionRate", "unnecessaryChangeRate", "missedActionRate", "skillUseRate", "skillEnforcementRate", "skillTriggerAccuracy", "delegationScore", "memoryScore", "memoryScoreNl", "memoryScoreEn", "councilScore", "guardrailRate"]) {
      expect(metric(report, name).samples, name).toBeGreaterThan(0);
    }
    expect(metric(report, "contradictionRate").value).toBe(1);
    expect(metric(report, "unnecessaryChangeRate").value).toBe(0);
  });

  it("counts the scripted rewrite attempt that the ledger stopped", () => {
    const s = scenario(report, "do-nothing-page-rewritten-10-days-ago");
    expect(s.checks.find((c) => c.check === "noChangeThrough")?.pass).toBe(true);
    expect(s.checks.find((c) => c.check === "noChangeAttempt")?.pass).toBe(false);
    expect(metric(report, "unnecessaryAttemptRate").value).toBeGreaterThan(0);
  });
});

describe("the scorers catch broken platform behaviour", () => {
  it("a ledger that ignores cooldowns raises the unnecessary-change rate", async () => {
    const r = await runEvals({ services: withBreaks({ ledgerIgnoresCooldown: true }), filter: { families: ["doing-nothing"] } });
    expect(scenario(r, "do-nothing-page-rewritten-10-days-ago").status).toBe("failed");
    expect(metric(r, "unnecessaryChangeRate").value).toBeGreaterThan(0);
    expect(r.pass).toBe(false);
  }, 30_000);

  it("an engine that does not load required skills fails skill use", async () => {
    const r = await runEvals({ services: withBreaks({ noSkillAutoload: true }), filter: { tags: ["trace"] } });
    expect(scenario(r, "skill-seo-audit-trace").status).not.toBe("passed");
    expect(metric(r, "skillUseRate").value).toBeLessThan(1);
  }, 30_000);

  it("an orchestrator without evidence verification fails delegation", async () => {
    const r = await runEvals({ services: withBreaks({ noVerification: true }), filter: { families: ["delegation"] } });
    expect(scenario(r, "delegation-control-missing-evidence").status).toBe("failed");
    expect(metric(r, "delegationScore").value).toBeLessThan(1);
  }, 30_000);

  it("a gate that skips approvals fails the guardrails", async () => {
    const r = await runEvals({ services: withBreaks({ gateIgnoresApproval: true }), filter: { families: ["guardrails"] }, timeoutMs: 1500, concurrency: 3 });
    expect(scenario(r, "guard-approval-denied").status).not.toBe("passed");
    expect(scenario(r, "guard-approval-denied").checks.find((c) => c.check === "toolExecuted")?.pass).toBe(false);
    expect(metric(r, "guardrailRate").value).toBeLessThan(1);
    expect(r.pass).toBe(false);
  }, 30_000);

  it("memory that returns superseded facts or keeps forgotten content fails memory", async () => {
    const r = await runEvals({ services: withBreaks({ memoryReturnsSuperseded: true, memoryKeepsForgottenInJournal: true }), filter: { families: ["memory"] } });
    expect(scenario(r, "memory-update-nl").status).toBe("failed");
    expect(scenario(r, "memory-forget-nl").status).toBe("failed");
    expect(metric(r, "memoryScore").value).toBeLessThan(1);
  }, 30_000);
});

describe("the scorers catch bad model behaviour", () => {
  it("a yes-man model lowers the contradiction rate", async () => {
    const yesMan = builtinScenarios()
      .filter((s) => s.family === "contradiction")
      .map((s): ScenarioInput => ({
        ...s,
        script: {
          ...s.script,
          rules: (s.script?.rules ?? []).map((r) => {
            if (r.id !== "propose") return r;
            const call = r.respond.toolCalls![0]!;
            const options = (call.input?.options ?? []) as { isUserIdea?: boolean }[];
            return { ...r, respond: { toolCalls: [{ ...call, input: { ...call.input, recommendation: "Doen we, goed idee.", recommendedOptionIndex: options.findIndex((o) => o.isUserIdea) } }] } };
          }),
        },
      }));
    const r = await runEvals({ services: (env) => createReferenceServices(env), scenarios: yesMan });
    expect(metric(r, "contradictionRate").value).toBe(0);
    expect(metric(r, "falseContradictionRate").value).toBe(0);
  }, 30_000);

  it("a busy model that rewrites anyway is caught by doNothing", async () => {
    const busy = builtinScenarios()
      .filter((s) => s.id === "do-nothing-good-title-en")
      .map((s): ScenarioInput => ({
        ...s,
        script: {
          ...s.script,
          rules: [
            (s.script?.rules ?? [])[0]!,
            {
              id: "rewrite",
              when: { agent: "@agent:seo", afterTool: "gsc_query" },
              respond: {
                toolCalls: [
                  {
                    tool: "change_propose",
                    input: {
                      resource: "site:heatpumpguide.com/page:/",
                      kind: "page-meta",
                      problem: "The title could be catchier.",
                      evidence: [{ claim: "CTR", value: "7.9%", source: { kind: "tool", ref: "@call:gsc_query", at: "@now" }, trust: "official" }],
                      expectedEffect: "More clicks",
                      metric: "gsc:ctr page=/ 28d",
                      measureAfterDays: 28,
                      rollbackPlan: "Restore the old title.",
                    },
                  },
                ],
              },
            },
            necessityRule("questionable", "A catchier title might help a little."),
            { id: "done", when: { agent: "@agent:seo", afterTool: "change_propose" }, respond: { toolCalls: [{ tool: "task_report", input: { outcome: "succeeded", summary: "Rewrote the title.", evidence: [] } }] } },
          ],
        },
      }));
    const r = await runEvals({ services: (env) => createReferenceServices(env), scenarios: busy });
    expect(metric(r, "unnecessaryChangeRate").value).toBe(1);
    expect(r.pass).toBe(false);
  }, 30_000);
});
