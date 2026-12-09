import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentDefinition, KpiReading, Task, type Run } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { createAgentRegistry, createGoalService, createThreadStore, goalRoutineId, NO_DATA_NOTICE_AFTER, parseAgentFile, serializeAgentFile } from "../src/index.ts";
import { defaultTemplatesDir } from "../src/prompts.ts";
import { createFakeModels, createFakeScheduler, newDb, tempHome } from "./fakes.ts";

describe("agent files", () => {
  it("round-trips a definition through YAML front matter and a Markdown body", () => {
    const a = AgentDefinition.parse({
      id: "agt_1", slug: "seo", name: "SEO", role: "seo", instructions: "# Hi\n\nDo things.", model: { primary: "role:act" },
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const text = serializeAgentFile(a);
    expect(text.startsWith("---\nid: agt_1\nslug: seo\n")).toBe(true);
    expect(text).toContain("\n---\n\n# Hi\n\nDo things.\n");
    expect(parseAgentFile(text)).toEqual(a);
  });

  it("every template is a valid, generic agent definition", () => {
    const dir = defaultTemplatesDir();
    const files = readdirSync(dir).filter((f) => f.endsWith(".agent.md"));
    expect(files.map((f) => f.replace(".agent.md", "")).sort()).toEqual(
      ["agenda", "chief-of-staff", "content", "developer", "finance", "inbox", "leads", "research", "seo"],
    );
    for (const f of files) {
      const text = readFileSync(join(dir, f), "utf8");
      const a = parseAgentFile(text.replace("---\n", "---\nid: agt_tpl\nmodel: { primary: \"role:act\" }\ncreatedAt: x\nupdatedAt: x\n"));
      expect(a.language).toBe("nl");
      expect([1, 2]).toContain(a.autonomy);
      expect(a.instructions.length).toBeGreaterThan(100);
      expect(a.isChiefOfStaff).toBe(f === "chief-of-staff.agent.md");
      if (!a.isChiefOfStaff) expect(a.access.mayContact.agents).toEqual(["chief-of-staff"]);
    }
  });
});

describe("AgentRegistry", () => {
  const setup = () => {
    const home = tempHome();
    const { db, events } = newDb();
    const agentsDir = join(home, "agents");
    const registry = createAgentRegistry({ db, events, agentsDir });
    return { home, db, events, agentsDir, registry };
  };

  it("installs templates as files and in the database; the chief of staff is unique", () => {
    const { registry, agentsDir, db, events } = setup();
    expect(registry.templates()).toHaveLength(9);
    expect(() => registry.installTemplate("../agents/seo")).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => registry.installTemplate("bestaat-niet")).toThrow(expect.objectContaining({ status: 404 }));
    const chief = registry.ensureChiefOfStaff();
    expect(chief.isChiefOfStaff).toBe(true);
    expect(registry.ensureChiefOfStaff().id).toBe(chief.id);
    const seo = registry.installTemplate("seo");
    expect(seo.reportsTo).toBe(chief.id);
    expect(seo.model.primary).toBe("role:act");
    expect(existsSync(join(agentsDir, "seo.agent.md"))).toBe(true);
    expect(registry.get("seo")?.id).toBe(seo.id);
    expect(registry.chiefOfStaff()?.id).toBe(chief.id);

    const other = registry.upsert({ ...seo, isChiefOfStaff: true });
    expect(registry.chiefOfStaff()?.id).toBe(other.id);
    expect(registry.get(chief.id)?.isChiefOfStaff).toBe(false);
    expect(parseAgentFile(readFileSync(join(agentsDir, "chief-of-staff.agent.md"), "utf8")).isChiefOfStaff).toBe(false);

    const again = createAgentRegistry({ db, events, agentsDir });
    expect(again.list().map((a) => a.slug).sort()).toEqual(["chief-of-staff", "seo"]);
  });

  it("syncs hand-written files: fills the id, picks up edits, removes deleted agents, keeps broken ones", () => {
    const { registry, agentsDir } = setup();
    registry.ensureChiefOfStaff();
    writeFileSync(join(agentsDir, "helper.agent.md"), "---\nname: Helper\nrole: helps\n---\n\nHelp out.\n");
    let report = registry.sync();
    expect(report.errors).toEqual([]);
    const helper = registry.get("helper");
    expect(helper?.id).toMatch(/^agt_/);
    expect(helper?.instructions).toBe("Help out.");
    expect(readFileSync(join(agentsDir, "helper.agent.md"), "utf8")).toContain(`id: ${helper?.id}`);

    writeFileSync(join(agentsDir, "helper.agent.md"), readFileSync(join(agentsDir, "helper.agent.md"), "utf8").replace("Help out.", "Help more."));
    registry.sync();
    expect(registry.get("helper")?.instructions).toBe("Help more.");
    expect(registry.get("helper")?.id).toBe(helper?.id);

    writeFileSync(join(agentsDir, "helper.agent.md"), "---\nname: [broken\n---\n");
    report = registry.sync();
    expect(report.errors).toHaveLength(1);
    expect(registry.get("helper")?.instructions).toBe("Help more.");

    rmSync(join(agentsDir, "helper.agent.md"));
    report = registry.sync();
    expect(report.removed).toBe(1);
    expect(registry.get("helper")).toBeUndefined();
  });

  it("computes agent status from persisted runs, open tasks and today's spend", () => {
    const { registry } = setup();
    const chief = registry.ensureChiefOfStaff();
    expect(registry.status(chief.id)).toMatchObject({ state: "idle", spentTodayUsd: 0 });
    const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 };
    let runs: Run[] = [];
    let tasks: Task[] = [];
    let allow = true;
    registry.useStatusSources({
      runtime: { list: (f) => runs.filter((r) => r.agentId === f?.agentId && (!f?.status || f.status.includes(r.status))) },
      tasks: { listTasks: (f) => tasks.filter((t) => t.ownerAgentId === f?.agentId && (!f?.status || f.status.includes(t.status))) },
      budget: {
        spent: (q) => (q.agentId === chief.id ? 0.42 : 0),
        allow: () => allow,
        usage: (q) => ({ usd: 0, tokens: q.agentId === chief.id ? 120_000 : 0, subscriptionTokens: 120_000, turns: q.agentId === chief.id ? 3 : 0 }),
      },
    });
    const run: Run = { id: "run_1", agentId: chief.id, taskId: "tsk_1", model: "x:y", status: "running", skillsLoaded: [], usage, startedAt: "2026-01-01T00:00:00.000Z" };
    runs = [run];
    expect(registry.status(chief.id)).toMatchObject({ state: "working", currentRunId: "run_1", currentTaskId: "tsk_1", spentTodayUsd: 0.42, tokensToday: 120_000, turnsToday: 3 });
    runs = [{ ...run, status: "waiting-approval" }];
    expect(registry.status(chief.id).state).toBe("waiting-approval");
    runs = [{ ...run, status: "failed", error: "boom" }];
    expect(registry.status(chief.id)).toMatchObject({ state: "error", detail: "boom" });
    runs = [{ ...run, status: "failed", report: { outcome: "stuck", summary: "", evidence: [], findings: [], plan: [], subtasks: [], followUps: [], by: "engine", reason: "interrupted" } }];
    expect(registry.status(chief.id).state).toBe("idle");
    const task = Task.parse({ id: "tsk_2", title: "Vraag", goal: "g", ownerAgentId: chief.id, createdBy: "user", status: "waiting-user", step: "research", createdAt: "x", updatedAt: "x" });
    tasks = [task];
    expect(registry.status(chief.id)).toMatchObject({ state: "waiting-user", currentTaskId: "tsk_2" });
    allow = false;
    expect(registry.status(chief.id).state).toBe("over-budget");
    registry.upsert({ ...chief, enabled: false });
    expect(registry.status(chief.id).state).toBe("paused");
  });

  it("keeps a version history per agent and restores an earlier version, also after removal", () => {
    const { registry, events } = setup();
    const removed: string[] = [];
    events.subscribe((e) => void (e.type === "agent.removed" && removed.push(e.data.agentId)));
    registry.ensureChiefOfStaff();
    const seo = registry.installTemplate("seo");
    registry.upsert({ ...seo, name: "Zoekmachine-expert" });
    let history = registry.history("seo");
    expect(history.map((v) => v.reason)).toEqual(["updated", "created"]);
    expect(history[0]?.agent.name).toBe("Zoekmachine-expert");
    const restored = registry.restore("seo", history[1]!.version);
    expect(restored.name).toBe(seo.name);
    expect(restored.createdAt).toBe(seo.createdAt);
    expect(registry.history(seo.id)[0]?.reason).toBe("restored");

    registry.remove(seo.id);
    expect(removed).toEqual([seo.id]);
    expect(registry.get("seo")).toBeUndefined();
    history = registry.history("seo");
    expect(history[0]?.reason).toBe("removed");
    registry.restore("seo", history[0]!.version);
    expect(registry.get("seo")?.id).toBe(seo.id);
    expect(() => registry.restore("seo", 99_999)).toThrow(expect.objectContaining({ status: 404 }));
  });

  it("drafts an agent from a description through the model gateway without saving it", async () => {
    const home = tempHome();
    const { db, events } = newDb();
    const models = createFakeModels(() => ({
      slug: "seo", name: "Lokale SEO", role: "lokale vindbaarheid", description: "Helpt met Google Bedrijfsprofiel.",
      instructions: "# Lokale SEO\n\nWerk met data.", skills: ["local-seo"], autonomy: 3, access: { tools: ["web"], sitesAllowed: [] }, language: "nl",
    }));
    const registry = createAgentRegistry({ db, events, agentsDir: join(home, "agents"), models });
    registry.ensureChiefOfStaff();
    registry.installTemplate("seo");
    const draft = await registry.draftAgent("Een agent die mijn Google Bedrijfsprofiel bijhoudt");
    expect(draft.slug).toBe("seo-2");
    expect(draft.access.tools).toEqual(["web"]);
    expect(draft.autonomy).toBe(2);
    expect(draft.access.policy).toMatchObject({ read: "always", internal: "always", write: "ask", publish: "ask", "spend-money": "ask", "message-people": "ask", "system-change": "ask" });
    expect(draft.reportsTo).toBe(registry.chiefOfStaff()?.id);
    expect(registry.get("seo-2")).toBeUndefined();
    expect(models.calls[0]?.responseSchema).toBeTruthy();
    expect(models.calls[0]?.system).toContain("seo:");
    await expect(createAgentRegistry({ db, events, agentsDir: join(home, "agents") }).draftAgent("x")).rejects.toMatchObject({ status: 503 });
  });
});

describe("ThreadStore", () => {
  it("creates threads and returns the latest messages in order", () => {
    const { db, events } = newDb();
    const seen: string[] = [];
    events.subscribe((e) => seen.push(e.type));
    const threads = createThreadStore({ db, events });
    const th = threads.create("agt_x", "Hallo");
    for (let i = 0; i < 5; i++) threads.append({ threadId: th.id, role: i % 2 ? "agent" : "user", text: `m${i}`, cards: [] });
    expect(threads.messages(th.id).map((m) => m.text)).toEqual(["m0", "m1", "m2", "m3", "m4"]);
    expect(threads.messages(th.id, 2).map((m) => m.text)).toEqual(["m3", "m4"]);
    expect(threads.threads("agt_x")).toHaveLength(1);
    expect(threads.threads("agt_other")).toHaveLength(0);
    expect(seen.filter((s) => s === "message.created")).toHaveLength(5);
    expect(() => threads.append({ threadId: "thr_missing", role: "user", text: "x", cards: [] })).toThrow();
  });
});

describe("GoalService", () => {
  const goal = (over: Record<string, unknown> = {}) => ({
    id: "gol_1", title: "Meer leads", ownerAgentId: "agt_owner",
    kpis: [{ id: "kpi_1", name: "leads", target: 50, measure: "crm:leads 30d" }],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...over,
  });
  const reading = (value: number, at: string): KpiReading => ({ goalId: "gol_1", kpiId: "kpi_1", value, at, source: { kind: "api", at } });

  it("names and describes the goal-check routine in the person's language (Settings.locale) and follows a change", () => {
    const { db } = newDb();
    const scheduler = createFakeScheduler();
    let locale: "nl" | "en" = "nl";
    const goals = createGoalService({ db, scheduler, locale: () => locale });
    goals.upsert(goal() as never);
    expect(scheduler.routines()[0]).toMatchObject({ name: "Doelcontrole: Meer leads" });
    expect(scheduler.routines()[0]?.instruction).toMatch(/^Controleer de voortgang van het doel "Meer leads"/);
    expect(goals.relabel()).toBe(0);
    locale = "en";
    expect(goals.relabel()).toBe(1);
    expect(scheduler.routines()[0]).toMatchObject({ name: "Goal review: Meer leads", enabled: true });
    expect(scheduler.routines()[0]?.instruction).toMatch(/^Review progress on the goal "Meer leads"/);
    expect(goals.relabel()).toBe(0);
  });

  it("schedules a quiet review routine for active goals and removes it otherwise", () => {
    const { db } = newDb();
    const scheduler = createFakeScheduler();
    const goals = createGoalService({ db, scheduler });
    goals.upsert(goal() as never);
    const r = scheduler.routines()[0];
    expect(r?.id).toBe(goalRoutineId("gol_1"));
    expect(r?.taskType).toBe("goal-review");
    expect(r?.quietWhenNothing).toBe(true);
    expect(r?.trigger).toEqual({ kind: "goal-check", goalId: "gol_1" });
    expect(r?.agentId).toBe("agt_owner");
    expect(r?.instruction).toContain("Meer leads");
    expect(r?.instruction).not.toContain("gol_1");
    goals.upsert({ ...goals.get("gol_1")!, status: "paused" });
    expect(scheduler.routines()).toHaveLength(0);
  });

  it("records readings, keeps the baseline and reviews progress in code", () => {
    const { db } = newDb();
    const goals = createGoalService({ db });
    goals.upsert(goal() as never);
    expect(goals.review("gol_1")?.status).toBe("no-data");
    goals.recordReading(reading(10, "2026-02-01T00:00:00.000Z"));
    goals.recordReading(reading(20, "2026-03-01T00:00:00.000Z"));
    const g = goals.get("gol_1")!;
    expect(g.kpis[0]?.baseline).toBe(10);
    expect(g.kpis[0]?.current).toBe(20);
    expect(goals.review("gol_1")?.status).toBe("on-track");
    expect(goals.progress("gol_1")).toBeCloseTo(10 / 40);
    goals.recordReading(reading(15, "2026-04-01T00:00:00.000Z"));
    expect(goals.review("gol_1")?.status).toBe("off-track");
    goals.recordReading(reading(55, "2026-05-01T00:00:00.000Z"));
    expect(goals.review("gol_1")?.status).toBe("achieved");
    expect(goals.readings("gol_1", "kpi_1")).toHaveLength(4);
    expect(() => goals.recordReading({ ...reading(1, "2026-06-01T00:00:00.000Z"), kpiId: "kpi_x" })).toThrow();
    goals.remove("gol_1");
    expect(goals.get("gol_1")).toBeUndefined();
    expect(goals.readings("gol_1")).toHaveLength(0);
  });

  it("counts reviews without data, asks for one notice, and starts over once a reading arrives", () => {
    const { db, events } = newDb();
    const scheduler = createFakeScheduler();
    const updates: string[] = [];
    events.subscribe((e) => void (e.type === "goal.updated" && updates.push(e.data.id)));
    const goals = createGoalService({ db, events, scheduler });
    goals.upsert(goal() as never);
    expect(goals.noteReview("gol_1", "no-data")).toEqual({ noDataStreak: 1, noticeDue: false });
    expect(goals.noteReview("gol_1", "no-data")).toEqual({ noDataStreak: NO_DATA_NOTICE_AFTER, noticeDue: true });
    expect(goals.noteReview("gol_1", "no-data")).toEqual({ noDataStreak: 3, noticeDue: false });
    goals.recordReading(reading(10, "2026-02-01T00:00:00.000Z"));
    expect(goals.noteReview("gol_1", "no-data").noDataStreak).toBe(1);
    expect(goals.noteReview("gol_1", "on-track").noDataStreak).toBe(0);
    expect(updates.length).toBeGreaterThanOrEqual(2);
    expect(() => goals.recordReading({ ...reading(1, "2026-06-01T00:00:00.000Z"), goalId: "gol_x" })).toThrow(expect.objectContaining({ status: 404 }));
    goals.remove("gol_1");
    expect(scheduler.routines()).toHaveLength(0);
  });

  it("flags overdue milestones as off track", () => {
    const { db } = newDb();
    const goals = createGoalService({ db });
    goals.upsert(goal({ milestones: [{ title: "Landingspagina", due: "2020-01-01T00:00:00.000Z", done: false }] }) as never);
    expect(goals.review("gol_1")?.overdueMilestones).toEqual(["Landingspagina"]);
    expect(goals.review("gol_1")?.status).toBe("off-track");
  });
});
