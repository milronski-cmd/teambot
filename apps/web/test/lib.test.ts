import { describe, expect, it } from "vitest";
import { Goal, Kpi, type AgentDefinition, type TeamBotEvent } from "@teambot/contracts";
import { cronTimes, describeCron, parseCron } from "../src/lib/cron.ts";
import { goalProgress, kpiProgress } from "../src/lib/kpi.ts";
import { canReportTo, orgLayout } from "../src/lib/org-layout.ts";
import { splitMarkdownBlocks } from "../src/lib/markdown-stream-blocks.ts";
import { runSteps } from "../src/lib/run-steps.ts";
import { webHref } from "../src/lib/web-href.ts";
import { groupJournal } from "../src/screens/memory.tsx";
import { splitArgs } from "../src/screens/settings-integrations.tsx";
import { secretFields } from "../src/screens/logins.tsx";
import { resolveViewUrl } from "../src/components/live-view.tsx";
import { dropTarget } from "../src/screens/team.tsx";
import { newHookToken, triggerValid } from "../src/screens/routines.tsx";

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
    expect(describeCron("15 * * * *")).toEqual({ kind: "hourly", minute: 15 });
    expect(describeCron("0 */1 * * *")).toEqual({ kind: "hourly", minute: 0 });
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
    // Without a baseline: on or under target is done, above it is target/current, never a flat 0%.
    expect(kpiProgress(kpi({ direction: "down", target: 2, current: 4 }))).toBeCloseTo(0.5);
    expect(kpiProgress(kpi({ direction: "down", target: 2, current: 2 }))).toBe(1);
    expect(kpiProgress(kpi({ direction: "down", target: 0, current: 3 }))).toBe(0);
    // A baseline already at or under target cannot measure progress towards it.
    expect(kpiProgress(kpi({ direction: "down", target: 5, baseline: 4, current: 6 }))).toBe(0);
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
  const ev = (seq: number, type: string, data: unknown) => ({ id: `evt_${seq}`, seq, at: "2026-12-09T08:00:00.000Z", type, runId: "run_1", data }) as TeamBotEvent;
  const run = (status: string, extra: object = {}) => ({
    id: "run_1", agentId: "agt_a", model: "m", status, skillsLoaded: [], usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: 0.02 }, startedAt: "2026-12-09T08:00:00.000Z", ...extra,
  });
  it("folds tool results into their call and merges text deltas, in seq order", () => {
    const { steps, usage } = runSteps([
      ev(3, "run.tool.result", { callId: "cal_1", ok: true, output: { n: 1 }, durationMs: 1200, gate: "allowed" }),
      ev(2, "run.tool.call", { id: "cal_1", runId: "run_1", agentId: "agt_a", toolId: "gsc.query", input: {}, at: "2026-12-09T08:00:00.000Z" }),
      ev(4, "run.text", { delta: "Klaar, ", messageId: "msg_1" }),
      ev(5, "run.text", { delta: "niets nodig.", messageId: "msg_1" }),
      ev(6, "run.usage", { inputTokens: 10, outputTokens: 5, costUsd: 0.01 }),
    ]);
    expect(steps.map((s) => s.kind)).toEqual(["tool", "text"]);
    expect(steps[0]).toMatchObject({ kind: "tool", result: { ok: true } });
    expect(steps[1]).toMatchObject({ text: "Klaar, niets nodig." });
    expect(usage).toMatchObject({ costUsd: 0.01 });
  });

  it("keeps one step for a call re-submitted after approval, with its final result", () => {
    const call = { id: "cal_1", runId: "run_1", agentId: "agt_a", toolId: "wp.update", input: {}, at: "2026-12-09T08:00:00.000Z" };
    const { steps } = runSteps([
      ev(1, "run.tool.call", call),
      ev(2, "run.tool.result", { callId: "cal_1", ok: false, error: "pending", durationMs: 1, gate: "pending-approval" }),
      ev(3, "run.tool.call", { ...call, approvalId: "apr_1" }),
      ev(4, "run.tool.result", { callId: "cal_1", ok: true, output: {}, durationMs: 5, gate: "allowed" }),
    ]);
    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ kind: "tool", call: { approvalId: "apr_1" }, result: { ok: true, gate: "allowed" } });
  });

  it("adds status steps only on a status change and ends with the report (question included)", () => {
    const report = { outcome: "ask-user", summary: "Twee opties", by: "agent", evidence: [], findings: [], plan: [], subtasks: [], followUps: [], question: { text: "NL of BE?", options: ["NL", "BE"] } };
    const { steps, usage } = runSteps([
      ev(1, "run.started", run("running")),
      ev(2, "run.updated", run("running")),
      ev(3, "run.updated", run("waiting-approval")),
      ev(4, "run.updated", run("waiting-approval")),
      ev(5, "run.finished", run("paused", { report })),
    ]);
    expect(steps.map((s) => s.kind)).toEqual(["started", "status", "finished"]);
    expect(steps[1]).toMatchObject({ status: "waiting-approval" });
    expect(steps[2]).toMatchObject({ status: "paused", report: { question: { text: "NL of BE?", options: ["NL", "BE"] } } });
    expect(usage).toMatchObject({ costUsd: 0.02 });
  });
});

describe("canReportTo", () => {
  const a = (id: string, reportsTo?: string, chief = false) => ({ id, reportsTo, isChiefOfStaff: chief }) as AgentDefinition;
  const agents = [a("chief", undefined, true), a("mila", "chief"), a("sven", "mila"), a("noor", "sven")];
  it("refuses self, cycles, unknown managers and a manager for the chief of staff", () => {
    expect(canReportTo(agents, "sven", "chief")).toBe(true);
    expect(canReportTo(agents, "sven", undefined)).toBe(true);
    expect(canReportTo(agents, "sven", "sven")).toBe(false);
    expect(canReportTo(agents, "mila", "noor")).toBe(false);
    expect(canReportTo(agents, "sven", "ghost")).toBe(false);
    expect(canReportTo(agents, "chief", "mila")).toBe(false);
  });
});

describe("groupJournal", () => {
  const j = (id: string, batchId?: string) => ({ id, op: "update", itemId: "m", actor: "system:memory", at: "2026-12-09T08:00:00.000Z", undone: false, ...(batchId ? { batchId } : {}) }) as never;
  it("groups entries of one batch where the batch first appears and keeps the rest in order", () => {
    const g = groupJournal([j("a"), j("b", "night"), j("c"), j("d", "night")]);
    expect(g.map((x) => ("entries" in x ? `batch:${x.entries.map((e) => e.id).join("")}` : x.id))).toEqual(["a", "batch:bd", "c"]);
  });
});

describe("splitArgs", () => {
  it("splits on spaces and keeps quoted parts together", () => {
    expect(splitArgs(`-y @mcp/server-filesystem "C:/Mijn Projecten" 'a b'`)).toEqual(["-y", "@mcp/server-filesystem", "C:/Mijn Projecten", "a b"]);
    expect(splitArgs("  ")).toEqual([]);
  });
});

describe("secretFields", () => {
  it("asks the fields the packages read for each kind of login", () => {
    expect(secretFields({ kind: "api-key", service: "telegram" }).map((f) => f.name)).toEqual(["token"]);
    expect(secretFields({ kind: "api-key", service: "dataforseo" }).map((f) => f.name)).toEqual(["apiKey"]);
    expect(secretFields({ kind: "password", service: "smtp" })).toEqual([
      { name: "username", secret: false },
      { name: "password", secret: true },
      { name: "totp", optional: true, secret: true },
    ]);
    expect(secretFields({ kind: "browser-session", service: "wp" })).toEqual([]);
  });
});

describe("resolveViewUrl", () => {
  const live = (p: string) => `http://127.0.0.1:4848/api/v1${p}?access_token=t`;
  it("streams API routes through liveUrl and opens external viewers as links", () => {
    expect(resolveViewUrl("/api/v1/computers/agt_a/live", live)).toEqual({ kind: "mjpeg", src: "http://127.0.0.1:4848/api/v1/computers/agt_a/live?access_token=t" });
    expect(resolveViewUrl("/logins/l1/station/live", live)).toEqual({ kind: "mjpeg", src: "http://127.0.0.1:4848/api/v1/logins/l1/station/live?access_token=t" });
    expect(resolveViewUrl("http://127.0.0.1:6080/vnc.html", live)).toEqual({ kind: "external", href: "http://127.0.0.1:6080/vnc.html" });
    expect(resolveViewUrl("/api/v1/computers/agt_a/live", () => undefined)).toBeNull();
  });
});

describe("dropTarget", () => {
  const at = (id: string, x: number, y: number) => ({ id, position: { x, y } });
  it("picks the card the dragged card overlaps most, never itself", () => {
    const others = [at("a", 0, 0), at("b", 150, 0), at("self", 100, 10)];
    expect(dropTarget(at("self", 100, 10), others)).toBe("b");
    expect(dropTarget(at("self", 20, 20), others)).toBe("a");
  });
  it("returns nothing when the card was dropped on empty canvas", () => {
    expect(dropTarget(at("self", 900, 900), [at("a", 0, 0)])).toBeUndefined();
  });
});

describe("triggerValid", () => {
  it("accepts complete triggers and rejects incomplete ones", () => {
    expect(triggerValid({ kind: "cron", expr: "0 9 * * 1-5", tz: "Europe/Amsterdam" })).toBe(true);
    expect(triggerValid({ kind: "cron", expr: "every monday", tz: "Europe/Amsterdam" })).toBe(false);
    expect(triggerValid({ kind: "interval", everyMinutes: 0 })).toBe(false);
    expect(triggerValid({ kind: "once", at: "2026-12-24T09:00:00.000Z" })).toBe(true);
    expect(triggerValid({ kind: "webhook", path: "../etc" })).toBe(false);
    expect(triggerValid({ kind: "webhook", path: "crm/new-lead" })).toBe(true);
    expect(triggerValid({ kind: "feed", url: "ftp://x" })).toBe(false);
    expect(triggerValid({ kind: "page-change", url: "https://example.com/prijzen" })).toBe(true);
  });
});

describe("newHookToken", () => {
  it("makes unguessable URL-safe tokens long enough for the contract", () => {
    const a = newHookToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(newHookToken()).not.toBe(a);
  });
});
