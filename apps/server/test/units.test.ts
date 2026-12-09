import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ChangeRecord, Goal, Kpi, Routine, Run, RunReport, Task } from "@teambot/contracts";
import { createAgentRegistry, createThreadStore } from "@teambot/orchestrator";
import { Db, EventLog } from "@teambot/store";
import { changeStats, createDevFakes, createMemoryAudit, cronMatcher, occurrences, slugify, type DevFakes } from "../src/dev-fakes.ts";
import { DEMO } from "../src/demo-data.ts";
import { homePaths, resourcePaths } from "../src/paths.ts";
import { DEFAULT_SETTINGS, createSettingsStore } from "../src/settings-store.ts";
import { resumeAll, stopAll } from "../src/stop-all.ts";
import { buildToday, goalProgress, kpiProgress } from "../src/today.ts";
import { measureFromReadings, quietResult } from "../src/wire.ts";

let fakes: DevFakes | undefined;
afterEach(() => fakes?.close());

const kpi = (p: Partial<Kpi>) => Kpi.parse({ id: "kpi_1", name: "k", target: 100, measure: "m", ...p });

describe("goal progress", () => {
  it("measures from baseline to target in both directions and clamps", () => {
    expect(kpiProgress(kpi({ baseline: 20, current: 60 }))).toBeCloseTo(0.5);
    expect(kpiProgress(kpi({ current: 150 }))).toBe(1);
    expect(kpiProgress(kpi({ baseline: 50, current: 10 }))).toBe(0);
    expect(kpiProgress(kpi({ direction: "down", baseline: 11, target: 2, current: 5.5 }))).toBeCloseTo(5.5 / 9);
    expect(kpiProgress(kpi({ direction: "down", target: 2, current: 1 }))).toBe(1);
    expect(kpiProgress(kpi({}))).toBeUndefined();
  });

  it("averages only KPIs with a reading; no readings means no progress claim", () => {
    const g = (kpis: Kpi[]) => Goal.parse({ id: "gol_1", title: "t", kpis, createdAt: "x", updatedAt: "x" });
    expect(goalProgress(g([kpi({ current: 50 }), kpi({})]))).toBeCloseTo(0.5);
    expect(goalProgress(g([kpi({})]))).toBeUndefined();
  });
});

describe("today", () => {
  it("keys quiet lines by routine, so a renamed routine task still folds into one line", () => {
    fakes = createDevFakes({ simulate: false });
    const now = new Date("2026-12-09T12:00:00Z");
    const t = (id: string, title: string, hoursAgo: number) =>
      Task.parse({
        id, title, goal: title, ownerAgentId: DEMO.seo, createdBy: "user", status: "done", routineId: "rtn_demo_daily_404",
        result: { outcome: "nothing-needed", summary: `${id}: niets` },
        createdAt: new Date(now.getTime() - (hoursAgo + 1) * 3_600_000).toISOString(), updatedAt: new Date(now.getTime() - hoursAgo * 3_600_000).toISOString(),
      });
    const tasks = [t("tsk_a", "404-check", 1), t("tsk_b", "404 controle", 2)];
    const today = buildToday({ bus: fakes.services.bus, orchestrator: { ...fakes.services.orchestrator, listTasks: () => tasks } }, now);
    expect(today.quietLines).toEqual(["404-check: tsk_a: niets"]);
  });

  it("shows today's tokens, the part on a subscription and the CLI turns next to the cost", () => {
    fakes = createDevFakes({ simulate: false });
    const budget = { ...fakes.services.budget, usage: () => ({ usd: 0, tokens: 1_700_000, subscriptionTokens: 1_650_000, turns: 9 }) };
    const today = buildToday({ bus: fakes.services.bus, budget }, new Date("2026-12-09T12:00:00Z"));
    expect(today.usageToday).toEqual({ tokens: 1_700_000, subscriptionTokens: 1_650_000, turns: 9 });
  });

  it("folds a routine that found nothing every hour into one quiet line, and lists no results", () => {
    fakes = createDevFakes({ simulate: false });
    const now = new Date("2026-12-09T12:00:00Z");
    const quiet = (i: number, title: string) =>
      Task.parse({
        id: `tsk_q${title.length}_${i}`, title, goal: title, ownerAgentId: DEMO.seo, createdBy: "user", status: "done",
        result: { outcome: "nothing-needed", summary: `run ${i}: niets gevonden` },
        createdAt: new Date(now.getTime() - (i + 1) * 3_600_000).toISOString(), updatedAt: new Date(now.getTime() - i * 3_600_000).toISOString(),
      });
    const tasks = [...Array.from({ length: 12 }, (_, i) => quiet(i, "404-check")), quiet(2, "Sitemap-check")];
    tasks[11] = Task.parse({ ...tasks[11]!, updatedAt: new Date(now.getTime() - 25 * 3_600_000).toISOString() });
    const s = { bus: fakes.services.bus, orchestrator: { ...fakes.services.orchestrator, listTasks: () => tasks } };
    const today = buildToday(s, now);
    expect(today.quietLines).toEqual(["404-check: run 0: niets gevonden", "Sitemap-check: run 2: niets gevonden"]);
    expect(today.recentResults).toEqual([]);
  });
});

describe("today: questions in a chat", () => {
  it("counts a question the chief asks in a chat as waiting for you, and drops it once the person answered there (run 2)", () => {
    const db = Db.memory();
    const bus = new EventLog(db);
    const home = mkdtempSync(join(tmpdir(), "tb5-today-"));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const registry = createAgentRegistry({ db, events: bus, agentsDir: join(home, "agents") });
    const chief = registry.ensureChiefOfStaff();
    const threads = createThreadStore({ db, events: bus });
    const thread = threads.create(chief.id, "SEO", "app");
    const runs: Run[] = [];
    const runtime = { list: (f: { agentId?: string } = {}) => runs.filter((r) => !f.agentId || r.agentId === f.agentId).sort((a, b) => b.startedAt.localeCompare(a.startedAt)), get: (id: string) => runs.find((r) => r.id === id) };
    registry.useStatusSources({ runtime });
    const run = (id: string, at: string, extra: Partial<Run>): Run =>
      Run.parse({ id, agentId: chief.id, threadId: thread.id, model: "cli:claude-code", status: "succeeded", startedAt: at, endedAt: at, ...extra });
    runs.push(run("run_task", "2026-12-09T06:14:00.000Z", { taskId: "tsk_1", threadId: undefined }));
    runs.push(run("run_ask", "2026-12-09T06:14:52.000Z", { status: "paused", report: RunReport.parse({ outcome: "ask-user", summary: "", question: { text: "Wil je de titel toch veranderen?", options: ["Nee", "Ja"] }, by: "agent" }) }));
    threads.append({ threadId: thread.id, role: "user", text: "Verander de titel.", cards: [] });
    const asked = threads.append({ threadId: thread.id, role: "agent", agentId: chief.id, runId: "run_ask", text: "Wil je de titel toch veranderen?\n- Nee\n- Ja", cards: [] });
    const s = { bus, registry, runtime: runtime as never, threads, orchestrator: { listTasks: () => [], getTask: () => undefined, goals: { list: () => [] } } as never };

    const today = buildToday(s, new Date("2026-12-09T06:20:00Z"));
    expect(today.questions.map((q) => q.id)).toEqual([asked.id]);
    expect(today.agents[0]?.status).toMatchObject({ state: "waiting-user", currentRunId: "run_ask" });

    threads.append({ threadId: thread.id, role: "user", text: "Nee, laat staan.", cards: [] });
    runs.push(run("run_answer", "2026-12-09T06:21:00.000Z", {}));
    const after = buildToday(s, new Date("2026-12-09T06:22:00Z"));
    expect(after.questions).toEqual([]);
    expect(after.agents[0]?.status.state).toBe("idle");
  });
});

describe("settings store", () => {
  it("returns defaults until saved, then the saved document", () => {
    const s = createSettingsStore({ db: Db.memory() });
    expect(s.get()).toEqual(DEFAULT_SETTINGS);
    s.save({ ...DEFAULT_SETTINGS, locale: "en" });
    expect(s.get().locale).toBe("en");
    expect(() => s.save({ ...DEFAULT_SETTINGS, theme: "neon" as "dark" })).toThrow();
    expect(() => s.save({ ...DEFAULT_SETTINGS, providers: { "Bad Id": { enabled: true, hasKey: false } } })).toThrow(/invalid provider id/);
  });

  it("hands out copies, so a caller cannot change the stored settings by mutating what it got", () => {
    const db = Db.memory();
    const s = createSettingsStore({ db });
    s.get().providers.openai = { enabled: true, hasKey: true };
    expect(s.get().providers).toEqual({});
    s.save({ ...DEFAULT_SETTINGS, locale: "en" });
    expect(createSettingsStore({ db }).get().locale).toBe("en");
  });
});

describe("slugify", () => {
  it("strips accents and symbols", () => {
    expect(slugify("Één Agent!! voor café")).toBe("een-agent-voor-cafe");
    expect(slugify("!!!")).toBe("agent");
  });
});

describe("change ledger fake", () => {
  const proposal = { kind: "page-meta", resource: "https://warmtepompgids.example/", metric: "gsc:ctr", measureAfterDays: 14, problem: "CTR daalt al drie weken", expectedEffect: "hogere CTR", rollbackPlan: "oude titel terugzetten" };
  it("records an invalid proposal as rejected (missing evidence) instead of throwing, and counts it in the stats", async () => {
    fakes = createDevFakes({ simulate: false });
    const l = fakes.services.ledger;
    const rec = await l.propose(DEMO.seo, { ...proposal, evidence: [] } as never);
    expect(rec).toMatchObject({ status: "rejected", rejectionCode: "missing-evidence" });
    expect(l.authorize(rec.id, { agentId: DEMO.seo })).toMatchObject({ ok: false });
    const stats = l.stats({ agentId: DEMO.seo });
    expect(stats.rejectedBy["missing-evidence"]).toBeGreaterThanOrEqual(1);
    const junk = await l.propose(DEMO.seo, { kind: "nonsense", resource: "x" } as never);
    expect(junk).toMatchObject({ status: "rejected", rejectionCode: "missing-evidence", kind: "other" });
  });
});

describe("changeStats", () => {
  it("counts the anti-busy metric: needless or ineffective changes per proposal", () => {
    const base = { id: "chg_1", agentId: "agt_a", kind: "page-meta", resource: "site/page", evidence: [], metric: "m", measureAfterDays: 7, rollbackPlan: "terug", problem: "", expectedEffect: "", createdAt: "2026-12-01T00:00:00Z" };
    const stats = changeStats([
      ChangeRecord.parse({ ...base, status: "rejected", rejectionCode: "cooldown" }),
      ChangeRecord.parse({ ...base, id: "chg_2", status: "kept", appliedAt: "2026-12-02T00:00:00Z", verdict: "improved" }),
      ChangeRecord.parse({ ...base, id: "chg_3", status: "reverted", appliedAt: "2026-12-02T00:00:00Z", verdict: "no-effect" }),
      ChangeRecord.parse({ ...base, id: "chg_4", status: "proposed" }),
    ]);
    expect(stats).toMatchObject({ proposed: 4, rejected: 1, applied: 2, kept: 1, reverted: 1, rejectedBy: { cooldown: 1 }, verdicts: { improved: 1, "no-effect": 1 } });
    expect(stats.busyRate).toBeCloseTo(0.5);
    expect(changeStats([]).busyRate).toBeNull();
  });
});

describe("cron", () => {
  it("uses OR when both day-of-month and day-of-week are restricted (standard cron)", () => {
    const m = cronMatcher("0 9 1 * 1")!;
    expect(m(new Date(2026, 11, 1, 9, 0))).toBe(true); // Tuesday the 1st
    expect(m(new Date(2026, 11, 7, 9, 0))).toBe(true); // Monday the 7th
    expect(m(new Date(2026, 11, 8, 9, 0))).toBe(false);
    const both = cronMatcher("0 9 * * 1")!;
    expect(both(new Date(2026, 11, 1, 9, 0))).toBe(false);
    expect(cronMatcher("61 * * * *")).toBeUndefined();
    expect(cronMatcher("* * *")).toBeUndefined();
  });
});

describe("wire helpers", () => {
  it("quietResult is quiet when every count is zero", () => {
    expect(quietResult({ merged: 0, expired: 0 }, "x")).toEqual({ nothing: true, important: false, needsYou: false });
    expect(quietResult({ merged: 2 }, "2 samengevoegd")).toEqual({ nothing: false, important: false, needsYou: false, summary: "2 samengevoegd" });
  });

  it("measureFromReadings takes the newest reading of a KPI with the change's metric, at or after measureAt", () => {
    const goal = Goal.parse({ id: "gol_1", title: "t", kpis: [Kpi.parse({ id: "kpi_ctr", name: "CTR", target: 5, measure: "ctr" }), Kpi.parse({ id: "kpi_x", name: "x", target: 1, measure: "other" })], createdAt: "x", updatedAt: "x" });
    const readings = [
      { goalId: "gol_1", kpiId: "kpi_ctr", value: 2.1, at: "2026-12-01T00:00:00Z", source: "gsc" },
      { goalId: "gol_1", kpiId: "kpi_ctr", value: 3.4, at: "2026-12-10T00:00:00Z", source: "gsc" },
      { goalId: "gol_1", kpiId: "kpi_ctr", value: 3.0, at: "2026-12-08T00:00:00Z", source: "gsc" },
      { goalId: "gol_1", kpiId: "kpi_x", value: 99, at: "2026-12-11T00:00:00Z", source: "gsc" },
    ];
    const goals = { list: () => [goal], readings: (goalId: string, kpiId?: string) => readings.filter((r) => r.goalId === goalId && (!kpiId || r.kpiId === kpiId)) };
    expect(measureFromReadings(goals as never, { metric: "ctr", measureAt: "2026-12-05T00:00:00Z" })).toBe(3.4);
    expect(measureFromReadings(goals as never, { metric: "ctr", measureAt: "2026-12-20T00:00:00Z" })).toBeUndefined();
    expect(measureFromReadings(goals as never, { metric: "missing" })).toBeUndefined();
  });
});

describe("paths", () => {
  it("resolves resources and TEAMBOT_HOME paths", () => {
    expect(resourcePaths("R")).toEqual({ prompts: join("R", "prompts"), templates: join("R", "templates", "agents"), skills: join("R", "skills") });
    expect(homePaths("H").evalReports).toBe(join("H", "evals", "reports"));
    expect(homePaths("H").db).toBe(join("H", "teambot.db"));
  });
});

describe("kill switch", () => {
  it("halts the gate, stops host control and the scheduler, pauses open tasks, stops runs and releases computers, in that order", async () => {
    fakes = createDevFakes({ simulate: false });
    const f = fakes.services;
    await f.computer.acquire(DEMO.seo);
    const order: string[] = [];
    const track = <T extends object>(obj: T, name: string, method: keyof T & string) => {
      const orig = (obj[method] as (...a: unknown[]) => unknown).bind(obj);
      return { ...obj, [method]: (...a: unknown[]) => (order.push(name), orig(...a)) } as T;
    };
    const s = {
      ...f,
      toolGate: track(f.toolGate, "gate", "stopAll"),
      computer: track(track(f.computer, "host", "stopHost"), "release", "release"),
      scheduler: track(f.scheduler, "scheduler", "stop"),
      orchestrator: track(f.orchestrator, "pause", "pause"),
      runtime: track(f.runtime, "run", "stop"),
    };
    const r = await stopAll(s, "user");
    expect([...new Set(order)]).toEqual(["gate", "host", "scheduler", "pause", "run", "release"]);
    expect(r).toMatchObject({ ok: true, gateHalted: true, hostStopped: true, schedulerStopped: true, errors: [] });
    expect(r.stoppedRuns).toContain("run_demo_month_report");
    expect(r.pausedTasks.sort()).toEqual(["tsk_demo_lead_followup", "tsk_demo_meta_title", "tsk_demo_month_report"].sort());
    expect(r.releasedComputers).toContain(DEMO.seo);
    expect(f.toolGate.halted()).toBe(true);
    expect(f.computer.hostState().stoppedUntil).toBeDefined();
    expect(f.orchestrator.getTask("tsk_demo_seo_week")?.status).toBe("done");
    expect(f.runtime.list({ status: ["running"] })).toEqual([]);
    expect(f.audit.list().at(-1)).toMatchObject({ action: "stop-all", actor: "user" });
  });

  it("resume-all lifts the gate halt and starts the scheduler; paused tasks stay paused", async () => {
    fakes = createDevFakes({ simulate: false });
    const s = fakes.services;
    await stopAll(s, "user");
    const start = vi.spyOn(s.scheduler, "start");
    expect(await resumeAll(s, "user")).toEqual({ ok: true });
    expect(s.toolGate.halted()).toBe(false);
    expect(start).toHaveBeenCalledOnce();
    expect(s.orchestrator.getTask("tsk_demo_month_report")?.status).toBe("paused");
    expect(s.audit.list().at(-1)).toMatchObject({ action: "resume-all" });
  });

  it("with nothing running it changes nothing and still reports ok", async () => {
    fakes = createDevFakes({ simulate: false });
    const s = fakes.services;
    await stopAll(s, "user");
    const second = await stopAll(s, "user");
    expect(second).toMatchObject({ ok: true, stoppedRuns: [], pausedTasks: [], releasedComputers: [], errors: [] });
  });

  it("keeps going when one target fails", async () => {
    fakes = createDevFakes({ simulate: false });
    const s = { ...fakes.services, runtime: { ...fakes.services.runtime, stop: async () => { throw new Error("boom"); } } };
    const r = await stopAll(s, "user");
    expect(r.errors).toEqual([{ target: "run:run_demo_month_report", error: "boom" }]);
    expect(r.pausedTasks.length).toBe(3);
  });

  it("keeps going when listing what to stop fails, and still finds runs through the runtime", async () => {
    fakes = createDevFakes({ simulate: false });
    const s = { ...fakes.services, registry: { ...fakes.services.registry, list: () => { throw new Error("db locked"); } } };
    const r = await stopAll(s, "user");
    expect(r.errors).toEqual([{ target: "agents", error: "db locked" }]);
    expect(r.stoppedRuns).toContain("run_demo_month_report");
    expect(r.pausedTasks.length).toBe(3);
  });

  it("works with only the bus and reports what it could not do", async () => {
    fakes = createDevFakes({ simulate: false });
    const r = await stopAll({ bus: fakes.services.bus }, "user");
    expect(r).toEqual({ ok: true, gateHalted: false, hostStopped: false, schedulerStopped: false, pausedTasks: [], stoppedRuns: [], releasedComputers: [], errors: [] });
  });

  it("reports a scheduler that does not stop in time instead of hanging", async () => {
    fakes = createDevFakes({ simulate: false });
    const s = { ...fakes.services, scheduler: { ...fakes.services.scheduler, stop: () => new Promise<void>(() => {}) } };
    const r = await stopAll(s, "user", { schedulerWaitMs: 20 });
    expect(r.schedulerStopped).toBe(false);
    expect(r.errors).toEqual([{ target: "scheduler", error: "still stopping after 20 ms" }]);
    expect(r.pausedTasks.length).toBe(3);
  });
});

describe("dev fakes", () => {
  it("demo data passes every contract schema (the event log validates on publish)", () => {
    fakes = createDevFakes({ simulate: false });
    expect(fakes.services.bus.lastSeq()).toBeGreaterThan(10);
    expect(fakes.services.registry.chiefOfStaff()?.id).toBe(DEMO.chief);
    expect(fakes.services.approvals.pending().length).toBe(2);
  });

  it("the demo database is in memory unless one is given", () => {
    fakes = createDevFakes({ simulate: false });
    expect(fakes.services.settings.get().locale).toBe("nl");
  });

  it("webhooks: unknown paths answer like a wrong token", () => {
    fakes = createDevFakes({ simulate: false });
    const sch = fakes.services.scheduler;
    expect(() => sch.handleWebhook("nope", {}, {})).toThrow(expect.objectContaining({ status: 401 }));
    expect(sch.handleWebhook("nope", {}, { authenticated: true })).toEqual({ matched: 0, jobIds: [] });
  });

  it("calendar expands cron, interval and once triggers", () => {
    const base = { id: "rtn_x", name: "x", agentId: "agt_x", instruction: "i", createdAt: "2026-12-07T00:00:00.000Z" };
    const from = new Date("2026-12-07T00:00:00");
    const to = new Date("2026-12-14T00:00:00");
    const cron = occurrences(Routine.parse({ ...base, trigger: { kind: "cron", expr: "0 9,13 * * 1-5" } }), from, to);
    expect(cron).toHaveLength(10);
    expect(new Date(cron[0]!).getHours()).toBe(9);
    expect(occurrences(Routine.parse({ ...base, trigger: { kind: "interval", everyMinutes: 720 } }), new Date("2026-12-07T00:00:00Z"), new Date("2026-12-08T00:00:00Z"))).toHaveLength(2);
    expect(occurrences(Routine.parse({ ...base, trigger: { kind: "once", at: "2026-12-10T10:00:00.000Z" } }), from, to)).toEqual(["2026-12-10T10:00:00.000Z"]);
    expect(occurrences(Routine.parse({ ...base, trigger: { kind: "cron", expr: "bad" } }), from, to)).toEqual([]);
    expect(occurrences(Routine.parse({ ...base, trigger: { kind: "cron", expr: "*/30 * * * 7" } }), from, to)).toHaveLength(48);
  });

  it("audit chain detects tampering", () => {
    const a = createMemoryAudit();
    a.append("user", "x");
    a.append("user", "y", "s", { n: 1 });
    expect(a.verify()).toEqual({ ok: true });
    (a.list()[0] as { action: string }).action = "changed";
    expect(a.verify()).toEqual({ ok: false, brokenAt: 1 });
  });

  it("simulated tasks move from queued to done on their own", async () => {
    fakes = createDevFakes({ simulate: true, stepMs: 5 });
    const o = fakes.services.orchestrator;
    const task = await o.submit({ text: "Demo-opdracht", attachments: [] }, "user");
    expect(task.status).toBe("queued");
    await new Promise((r) => setTimeout(r, 60));
    expect(o.getTask(task.id)?.status).toBe("done");
  });
});
