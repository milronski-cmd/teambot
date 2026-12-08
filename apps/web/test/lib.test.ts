import { describe, expect, it } from "vitest";
import { Goal, Kpi } from "@teambot/contracts";
import { cronTimes, describeCron, parseCron } from "../src/lib/cron.ts";
import { goalProgress, kpiProgress } from "../src/lib/kpi.ts";
import { orgLayout } from "../src/lib/org-layout.ts";
import { splitMarkdownBlocks } from "../src/lib/markdown-stream-blocks.ts";
import { runSteps } from "../src/lib/run-steps.ts";
import { webHref } from "../src/lib/web-href.ts";
import { auditLinked } from "../src/screens/settings.tsx";

describe("cron", () => {
  it("rejects malformed expressions", () => {
    expect(parseCron("* * *")).toBeNull();
    expect(parseCron("61 * * * *")).toBeNull();
    expect(parseCron("*/0 * * * *")).toBeNull();
    expect(cronTimes("nonsense", new Date(2026, 11, 7), new Date(2026, 11, 14))).toEqual([]);
  });

  it("lists weekday fire times inside the window", () => {
    const from = new Date(2026, 11, 7);
    const to = new Date(2026, 11, 14);
    const times = cronTimes("0 9 * * 1-5", from, to);
    expect(times).toHaveLength(5);
    expect(times.every((d) => d.getHours() === 9 && d.getDay() >= 1 && d.getDay() <= 5)).toBe(true);
  });

  it("treats 7 as Sunday and ORs day-of-month with day-of-week like cron does", () => {
    const sundays = cronTimes("30 8 * * 7", new Date(2026, 11, 1), new Date(2027, 0, 1));
    expect(sundays.map((d) => d.getDate())).toEqual([6, 13, 20, 27]);
    const both = cronTimes("0 12 1 * 1", new Date(2026, 11, 1), new Date(2026, 11, 15));
    expect(both.map((d) => d.getDate())).toEqual([1, 7, 14]);
    const weekend = cronTimes("0 10 * * 5-7", new Date(2026, 11, 7), new Date(2026, 11, 14));
    expect(weekend.map((d) => d.getDay())).toEqual([5, 6, 0]);
  });

  it("respects the limit", () => {
    expect(cronTimes("* * * * *", new Date(2026, 11, 7), new Date(2026, 11, 8), 10)).toHaveLength(10);
  });

  it("describes common shapes and falls back to custom", () => {
    expect(describeCron("0 9 * * 1-5")).toEqual({ kind: "weekdays", times: ["09:00"] });
    expect(describeCron("0 7,19 * * *")).toEqual({ kind: "daily", times: ["07:00", "19:00"] });
    expect(describeCron("0 8 * * 1")).toEqual({ kind: "weekly", days: [1], times: ["08:00"] });
    expect(describeCron("*/15 * * * *")).toEqual({ kind: "every-minutes", minutes: 15 });
    expect(describeCron("5 */2 * * *")).toEqual({ kind: "every-hours", hours: 2 });
    expect(describeCron("0 9 1 * *")).toEqual({ kind: "custom" });
  });
});

describe("webHref", () => {
  it("only lets http(s) links from agent or web content through", () => {
    expect(webHref("https://example.com/a?b=1")).toBe("https://example.com/a?b=1");
    expect(webHref("http://127.0.0.1:6080/x")).toBe("http://127.0.0.1:6080/x");
    expect(webHref("javascript:alert(1)")).toBeUndefined();
    expect(webHref(" JaVaScRiPt:alert(1)")).toBeUndefined();
    expect(webHref("data:text/html,<b>x</b>")).toBeUndefined();
    expect(webHref("file:///C:/Users")).toBeUndefined();
    expect(webHref("not a url")).toBeUndefined();
    expect(webHref(undefined)).toBeUndefined();
  });
});

describe("kpi progress", () => {
  const kpi = (k: Partial<Kpi>) => Kpi.parse({ id: "kpi_1", name: "k", measure: "m", target: 10, ...k });

  it("is undefined until measured", () => {
    expect(kpiProgress(kpi({}))).toBeUndefined();
  });

  it("goes from baseline to target for up-KPIs and clamps", () => {
    expect(kpiProgress(kpi({ baseline: 2, current: 6 }))).toBeCloseTo(0.5);
    expect(kpiProgress(kpi({ baseline: 2, current: 14 }))).toBe(1);
    expect(kpiProgress(kpi({ baseline: 2, current: 0 }))).toBe(0);
  });

  it("inverts for down-KPIs", () => {
    expect(kpiProgress(kpi({ direction: "down", target: 2, baseline: 10, current: 6 }))).toBeCloseTo(0.5);
    expect(kpiProgress(kpi({ direction: "down", target: 2, baseline: 10, current: 1 }))).toBe(1);
  });

  it("averages measured KPIs only", () => {
    const g = Goal.parse({
      id: "gol_1", title: "g", createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z",
      kpis: [{ id: "kpi_a", name: "a", measure: "m", target: 10, current: 5 }, { id: "kpi_b", name: "b", measure: "m", target: 10 }],
    });
    expect(goalProgress(g)).toBeCloseTo(0.5);
    expect(goalProgress({ ...g, kpis: [] })).toBeUndefined();
  });
});

describe("orgLayout", () => {
  it("centres managers over their reports and puts the chief first", () => {
    const { positions, edges } = orgLayout([
      { id: "b", name: "B", reportsTo: "chief", isChiefOfStaff: false },
      { id: "a", name: "A", reportsTo: "chief", isChiefOfStaff: false },
      { id: "chief", name: "Z", isChiefOfStaff: true },
    ]);
    expect(positions.get("chief")).toMatchObject({ x: 120, y: 0, depth: 0 });
    expect(positions.get("a")).toMatchObject({ x: 0, depth: 1 });
    expect(positions.get("b")).toMatchObject({ x: 240, depth: 1 });
    expect(edges).toEqual([{ source: "chief", target: "a" }, { source: "chief", target: "b" }]);
  });

  it("survives cycles and unknown managers", () => {
    const { positions } = orgLayout([
      { id: "x", name: "X", reportsTo: "y", isChiefOfStaff: false },
      { id: "y", name: "Y", reportsTo: "x", isChiefOfStaff: false },
      { id: "z", name: "Z", reportsTo: "gone", isChiefOfStaff: false },
    ]);
    expect(positions.size).toBe(3);
  });
});

describe("splitMarkdownBlocks", () => {
  it("keeps fenced code with blank lines in one block", () => {
    const blocks = splitMarkdownBlocks("Intro\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\nEnd");
    expect(blocks).not.toBeNull();
    expect(blocks!.some((b) => b.includes("const a = 1;\n\nconst b = 2;"))).toBe(true);
    expect(blocks![blocks!.length - 1]).toContain("End");
  });
});

describe("runSteps", () => {
  const ev = (seq: number, type: string, data: unknown) => ({ id: `evt_${seq}`, seq, at: "2026-12-09T08:00:00.000Z", type, runId: "run_1", data });
  it("folds tool results into their call, merges text deltas and ignores invalid events", () => {
    const { steps, usage } = runSteps([
      ev(3, "run.tool.result", { callId: "cal_1", ok: true, output: { n: 1 }, durationMs: 1200, gate: "allowed" }),
      ev(2, "run.tool.call", { id: "cal_1", runId: "run_1", agentId: "agt_a", toolId: "gsc.query", input: {}, at: "2026-12-09T08:00:00.000Z" }),
      ev(4, "run.text", { delta: "Klaar, ", messageId: "msg_1" }),
      ev(5, "run.text", { delta: "niets nodig.", messageId: "msg_1" }),
      { garbage: true },
      ev(6, "run.usage", { inputTokens: 10, outputTokens: 5, costUsd: 0.01 }),
    ]);
    expect(steps.map((s) => s.kind)).toEqual(["tool", "text"]);
    expect(steps[0]).toMatchObject({ kind: "tool", result: { ok: true } });
    expect(steps[1]).toMatchObject({ text: "Klaar, niets nodig." });
    expect(usage).toMatchObject({ costUsd: 0.01 });
  });
});

describe("auditLinked", () => {
  const e = (seq: number, prevHash: string, hash: string) => ({ seq, at: "2026-12-09T08:00:00.000Z", actor: "user", action: "x", prevHash, hash });
  it("accepts an unbroken chain and points at the first break", () => {
    expect(auditLinked([e(1, "0", "a"), e(2, "a", "b"), e(3, "b", "c")] as never)).toEqual({ ok: true });
    expect(auditLinked([e(1, "0", "a"), e(2, "a", "b"), e(3, "x", "c")] as never)).toEqual({ ok: false, brokenAt: 3 });
  });
});
