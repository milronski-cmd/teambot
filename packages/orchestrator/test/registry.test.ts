import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AgentDefinition, KpiReading } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { createAgentRegistry, createGoalService, createThreadStore, goalRoutineId, parseAgentFile, serializeAgentFile } from "../src/index.ts";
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
    expect(() => registry.installTemplate("../agents/seo")).toThrow(/unknown agent template/);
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

  it("tracks agent status from run and status events", () => {
    const { registry, events } = setup();
    const chief = registry.ensureChiefOfStaff();
    expect(registry.status(chief.id).state).toBe("idle");
    const run = { id: "run_1", agentId: chief.id, model: "x:y", status: "running" as const, skillsLoaded: [], usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, startedAt: "t" };
    events.publish({ type: "run.started", agentId: chief.id, runId: run.id, data: run });
    expect(registry.status(chief.id).state).toBe("working");
    events.publish({ type: "run.finished", agentId: chief.id, runId: run.id, data: { ...run, status: "succeeded" } });
    expect(registry.status(chief.id).state).toBe("idle");
  });

  it("drafts an agent from a description through the model gateway without saving it", async () => {
    const home = tempHome();
    const { db, events } = newDb();
    const models = createFakeModels(() => ({
      slug: "seo", name: "Lokale SEO", role: "lokale vindbaarheid", description: "Helpt met Google Bedrijfsprofiel.",
      instructions: "# Lokale SEO\n\nWerk met data.", skills: ["local-seo"], autonomy: 1, access: { tools: ["web"], sitesAllowed: [] }, language: "nl",
    }));
    const registry = createAgentRegistry({ db, events, agentsDir: join(home, "agents"), models });
    registry.ensureChiefOfStaff();
    registry.installTemplate("seo");
    const draft = await registry.draftAgent("Een agent die mijn Google Bedrijfsprofiel bijhoudt");
    expect(draft.slug).toBe("seo-2");
    expect(draft.access.tools).toEqual(["web"]);
    expect(draft.reportsTo).toBe(registry.chiefOfStaff()?.id);
    expect(registry.get("seo-2")).toBeUndefined();
    expect(models.calls[0]?.responseSchema).toBeTruthy();
    expect(models.calls[0]?.system).toContain("seo:");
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

  it("schedules a quiet review routine for active goals and removes it otherwise", () => {
    const { db } = newDb();
    const scheduler = createFakeScheduler();
    const goals = createGoalService({ db, scheduler });
    goals.upsert(goal() as never);
    const r = scheduler.routines()[0];
    expect(r?.id).toBe(goalRoutineId("gol_1"));
    expect(r?.taskType).toBe("goal-review");
    expect(r?.quietWhenNothing).toBe(true);
    expect(r?.instruction).toContain("[goal:gol_1]");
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

  it("flags overdue milestones as off track", () => {
    const { db } = newDb();
    const goals = createGoalService({ db });
    goals.upsert(goal({ milestones: [{ title: "Landingspagina", due: "2020-01-01T00:00:00.000Z", done: false }] }) as never);
    expect(goals.review("gol_1")?.overdueMilestones).toEqual(["Landingspagina"]);
    expect(goals.review("gol_1")?.status).toBe("off-track");
  });
});
