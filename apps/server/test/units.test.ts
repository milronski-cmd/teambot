import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Goal, Kpi, Routine, Run, type GenerateRequest, type ModelGateway } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createAgentDrafter, slugify } from "../src/agent-drafter.ts";
import { createDevFakes, createMemoryAudit, occurrences, type DevFakes } from "../src/dev-fakes.ts";
import { DEMO } from "../src/demo-data.ts";
import { createEventIndex } from "../src/event-index.ts";
import { defaultDirs } from "../src/paths.ts";
import { DEFAULT_SETTINGS, createSettingsStore } from "../src/settings-store.ts";
import { stopAll } from "../src/stop-all.ts";
import { createTemplateCatalog, frontMatter } from "../src/templates.ts";
import { goalProgress, kpiProgress } from "../src/today.ts";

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

describe("event index", () => {
  it("finds runs, their trace, runs per task, active runs and decision parts in the durable log", () => {
    const db = Db.memory();
    const bus = new EventLog(db);
    const run = Run.parse({ id: "run_a", agentId: "agt_a", taskId: "tsk_a", model: "x:y", status: "running", startedAt: "2026-12-08T10:00:00Z" });
    bus.publish({ type: "run.started", agentId: "agt_a", runId: run.id, data: run });
    bus.publish({ type: "run.started", agentId: "agt_a", runId: "run_b", data: { ...run, id: "run_b", taskId: "tsk_b" } });
    bus.publish({ type: "run.skill.loaded", runId: run.id, data: { skillId: "s", version: "1" } });
    bus.publish({ type: "run.finished", agentId: "agt_a", runId: run.id, data: { ...run, status: "succeeded", endedAt: "2026-12-08T10:05:00Z" } });
    const ix = createEventIndex({ db });
    expect(ix.run("run_a")?.status).toBe("succeeded");
    expect(ix.runEvents("run_a").map((e) => e.type)).toEqual(["run.started", "run.skill.loaded", "run.finished"]);
    expect(ix.runsForTask("tsk_a").map((r) => r.id)).toEqual(["run_a"]);
    expect(ix.activeRuns().map((r) => r.id)).toEqual(["run_b"]);
    expect(ix.run("run_missing")).toBeUndefined();
    expect(ix.proposal("prp_missing")).toBeUndefined();
  });
});

describe("settings store", () => {
  it("returns defaults until saved, then the saved document", () => {
    const s = createSettingsStore({ db: Db.memory() });
    expect(s.get()).toEqual(DEFAULT_SETTINGS);
    s.save({ ...DEFAULT_SETTINGS, locale: "en" });
    expect(s.get().locale).toBe("en");
    expect(() => s.save({ ...DEFAULT_SETTINGS, theme: "neon" as "dark" })).toThrow();
  });
});

describe("templates", () => {
  it("reads name and description from *.agent.md front matter", () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-tpl-"));
    try {
      writeFileSync(join(dir, "seo.agent.md"), '---\nname: "SEO-specialist"\ndescription: Bewaakt posities\nmodel: x\n---\n# body');
      writeFileSync(join(dir, "README.md"), "not a template");
      mkdirSync(join(dir, "sub"));
      expect(createTemplateCatalog({ dir }).list()).toEqual([{ slug: "seo", name: "SEO-specialist", description: "Bewaakt posities" }]);
      expect(createTemplateCatalog({ dir: join(dir, "missing") }).list()).toEqual([]);
      expect(frontMatter("no front matter")).toEqual({});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("agent drafter", () => {
  const model = (json: unknown, seen: GenerateRequest[] = []): ModelGateway => ({
    stream: () => (async function* () {})(),
    generate: async (req) => {
      seen.push(req);
      return { text: JSON.stringify(json), json, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, model: "test:model" };
    },
    embed: async () => [],
    resolve: async () => "test:act",
    status: async () => [],
  });

  it("uses the prompt file, caps autonomy and keeps risky actions on ask", async () => {
    fakes = createDevFakes({ simulate: false });
    const seen: GenerateRequest[] = [];
    const drafter = createAgentDrafter({
      models: model({ name: "SEO Hulp", slug: "seo-specialist", role: "r", autonomy: 3, tools: ["web_fetch"] }, seen),
      registry: fakes.services.registry,
      promptsDir: defaultDirs.prompts,
    });
    const a = await drafter.draft("Een tweede SEO-specialist");
    expect(seen[0]?.system).toContain("Never choose 3");
    expect(seen[0]?.system).not.toContain("version:");
    expect(seen[0]?.responseSchema).toBeTruthy();
    expect(a.autonomy).toBe(2);
    expect(a.slug).toBe("seo-specialist-2");
    expect(a.reportsTo).toBe(DEMO.chief);
    expect(a.access.policy).toMatchObject({ publish: "ask", "spend-money": "ask", "message-people": "ask", "system-change": "ask" });
    expect(a.access.tools).toEqual(["web_fetch"]);
  });

  it("rejects unusable model output with 502 instead of saving garbage", async () => {
    const drafter = createAgentDrafter({ models: model({ nope: true }), promptsDir: defaultDirs.prompts });
    await expect(drafter.draft("iets")).rejects.toMatchObject({ status: 502, code: "draft-invalid" });
    await expect(drafter.draft(" ")).rejects.toMatchObject({ status: 400 });
  });

  it("slugify strips accents and symbols", () => {
    expect(slugify("Één Agent!! voor café")).toBe("een-agent-voor-cafe");
    expect(slugify("!!!")).toBe("agent");
  });
});

describe("kill switch", () => {
  it("stops running runs, pauses open tasks, stops routines and releases computers", async () => {
    fakes = createDevFakes({ simulate: false });
    const s = fakes.services;
    await s.computer.acquire(DEMO.seo);
    const r = await stopAll(s, "user");
    expect(r.stoppedRuns).toContain("run_demo_month_report");
    expect(r.pausedTasks.sort()).toEqual(["tsk_demo_lead_followup", "tsk_demo_meta_title", "tsk_demo_month_report"].sort());
    expect(r.releasedComputers).toEqual([DEMO.seo]);
    expect(r.schedulerStopped).toBe(true);
    expect(s.orchestrator.getTask("tsk_demo_seo_week")?.status).toBe("done");
    expect(s.events.activeRuns()).toEqual([]);
    expect(s.audit.list().at(-1)).toMatchObject({ action: "stop-all", actor: "user" });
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
});

describe("dev fakes", () => {
  it("demo data passes every contract schema (the event log validates on publish)", () => {
    fakes = createDevFakes({ simulate: false });
    expect(fakes.services.bus.lastSeq()).toBeGreaterThan(10);
    expect(fakes.services.registry.chiefOfStaff()?.id).toBe(DEMO.chief);
    expect(fakes.services.approvals.pending().length).toBe(2);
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
