import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { JOB_KIND, systemRoutineId, type Job, type JobControl } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { FACTORY_NAMES, SYSTEM_ROUTINES, loadPackageFactories, wireServices, type WireOptions } from "../src/wire.ts";
import { fakeFactories, type FakeWiring } from "./fake-factories.ts";

let home: string;
let fw: FakeWiring | undefined;
const logs: string[] = [];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tb5-wire-"));
  logs.length = 0;
});
afterEach(() => {
  fw?.fakes.close();
  rmSync(home, { recursive: true, force: true });
});

const wire = (w: FakeWiring, extra: Partial<WireOptions> = {}) =>
  wireServices({ db: Db.memory(), home, resourcesDir: join(home, "res"), factories: w.factories, wakeTimer: false, log: (l) => logs.push(l), ...extra });
const job = (kind: string): Job => ({ id: "job_1", queue: "system", kind, payload: {}, status: "running", attempts: 1, maxAttempts: 3, runAt: "", createdAt: "", updatedAt: "" });
const ctl: JobControl = {
  signal: new AbortController().signal,
  heartbeat: () => {},
  wait: () => {
    throw new Error("not parked in tests");
  },
  checkpoint: () => {},
};

describe("wireServices", () => {
  it("builds the packages in the WIRING.md order, council before ledger, gate after the ledger", () => {
    fw = fakeFactories();
    wire(fw);
    const created = fw.calls.filter((c) => c.startsWith("create:")).map((c) => c.slice(7));
    expect(created).toEqual([
      "createAuditLog", "createVault", "createBudgetService", "createDrivers", "createModelGateway", "createScheduler",
      "createApprovalService", "createAgentRegistry", "createThreadStore", "createMemoryService", "createDecisionCouncil", "createChangeLedger",
      "createToolGate", "createSkillService", "createKnowledgeService", "createComputerService", "createMcpHub", "createAgentRuntime",
      "createGoalService", "createOrchestrator", "createChannelGateway", "createNotifier",
      "createMemoryTools", "createSkillTools", "createCouncilTools", "createKnowledgeTools", "createGatewayTools", "createSummaryJob", "createSecuritySweep",
    ]);
    expect(fw.calls).toContain("life:registry.useStatusSources");
  });

  it("passes prompts from <resources>/prompts/<package> and data dirs under TEAMBOT_HOME", () => {
    fw = fakeFactories();
    wire(fw);
    const prompts = (pkg: string) => join(home, "res", "prompts", pkg);
    expect(fw.deps.get("createAgentRegistry")).toMatchObject({ agentsDir: join(home, "agents"), templatesDir: join(home, "res", "templates", "agents"), promptsDir: prompts("orchestrator") });
    expect(fw.deps.get("createSkillService")).toMatchObject({ home, builtinDir: join(home, "res", "skills"), promptsDir: prompts("skills") });
    expect(fw.deps.get("createVault")).toMatchObject({ dir: join(home, "vault") });
    expect(fw.deps.get("createAgentRuntime")).toMatchObject({ promptsDir: prompts("engine") });
    expect(fw.deps.get("createOrchestrator")).toMatchObject({ limits: { chatHistory: 0 } });
    // Verification sees the changes a task made in the ledger.
    expect(fw.deps.get("createOrchestrator")?.changes).toBe(fw.fakes.services.ledger);
    expect(fw.deps.get("createDrivers")).toMatchObject({ promptsDir: prompts("drivers") });
  });

  it("passes phone push settings through to the notifier", () => {
    fw = fakeFactories();
    wire(fw, { push: { webPush: { subject: "mailto:owner@example.com" } } });
    expect(fw.deps.get("createNotifier")).toMatchObject({ push: { webPush: { subject: "mailto:owner@example.com" } } });
  });

  it("APNs reads its ids from Settings.push on every send; the key stays in the vault", () => {
    fw = fakeFactories();
    const w = wire(fw);
    const apns = (fw.deps.get("createNotifier") as { push: { apns: () => unknown } }).push.apns;
    expect(apns()).toBeUndefined();
    const cur = w.services.settings.get();
    w.services.settings.save({ ...cur, push: { apns: { keyId: "ABC123DEFG", teamId: "TEAM123456", hasKey: false } } });
    expect(apns()).toBeUndefined();
    w.services.settings.save({ ...cur, push: { apns: { keyId: "ABC123DEFG", teamId: "TEAM123456", bundleId: "app.teambot.companion", hasKey: false } } });
    expect(apns()).toEqual({ loginId: "push-apns", keyId: "ABC123DEFG", teamId: "TEAM123456", topic: "app.teambot.companion" });
  });

  it("models and the gate read the settings on every call", () => {
    fw = fakeFactories();
    const w = wire(fw);
    const models = fw.deps.get("createModelGateway") as { getRouting: () => unknown; getProviders: () => unknown };
    const gate = fw.deps.get("createToolGate") as { policy: () => { denyTools?: string[] } };
    const cur = w.services.settings.get();
    w.services.settings.save({ ...cur, routing: { act: { primary: "anthropic:claude-x", fallback: [], pauseInsteadOfWeakerFallback: false } }, security: { ...cur.security, denyTools: ["shell_exec"] } });
    expect(models.getRouting()).toEqual({ roles: { act: { primary: "anthropic:claude-x", fallback: [], pauseInsteadOfWeakerFallback: false } } });
    expect(gate.policy()).toEqual({ denyTools: ["shell_exec"] });
  });

  it("the local embedder reads Settings.embeddings.allowModelDownload on every call (off by default) and caches under the home", () => {
    fw = fakeFactories();
    const w = wire(fw);
    const models = fw.deps.get("createModelGateway") as { allowModelDownload: () => boolean; modelsDir: string };
    expect(models.modelsDir).toBe(join(home, "models"));
    expect(models.allowModelDownload()).toBe(false);
    w.services.settings.save({ ...w.services.settings.get(), embeddings: { allowModelDownload: true } });
    expect(models.allowModelDownload()).toBe(true);
    expect(w.services.embeddings).toBeDefined();
  });

  it("without a local embedder (scripted models) there is no embeddings service, and the start does not need one", async () => {
    fw = fakeFactories();
    const w = wire(fw, { models: fw.fakes.services.models });
    expect(w.services.embeddings).toBeUndefined();
    await w.start();
    expect(fw.calls).not.toContain("life:embeddings.apply");
  });

  it("registers every platform tool in the gate and logs a refused one instead of failing", () => {
    fw = fakeFactories({ failTool: "skill_load" });
    wire(fw);
    expect(fw.registered).toEqual(["memory_search", "propose_change", "delegate_task", "knowledge_search", "notify_user", "computer_use"]);
    expect(logs.some((l) => l.includes("skill_load not registered"))).toBe(true);
  });

  it("registers the system job handlers right after the scheduler, before any package", () => {
    fw = fakeFactories();
    wire(fw);
    const firstHandlers = fw.calls.slice(fw.calls.indexOf("create:createScheduler") + 1, fw.calls.indexOf("create:createScheduler") + 6);
    expect(firstHandlers.sort()).toEqual(SYSTEM_ROUTINES.map((r) => `handler:${r.kind}`).sort());
  });

  it("system handlers answer quietly when there is nothing, and logins that broke need the person", async () => {
    fw = fakeFactories();
    wire(fw);
    expect(await fw.handlers.get(JOB_KIND.memoryDream)!(job(JOB_KIND.memoryDream), ctl)).toEqual({ nothing: true, important: false, needsYou: false });
    expect(await fw.handlers.get(JOB_KIND.skillsCurate)!(job(JOB_KIND.skillsCurate), ctl)).toMatchObject({ nothing: true });
    const logins = await fw.handlers.get(JOB_KIND.loginsCheck)!(job(JOB_KIND.loginsCheck), ctl);
    expect(logins).toMatchObject({ nothing: false, needsYou: true });
    expect((logins as { summary: string }).summary).toContain("lgn_a");
    expect((logins as { summary: string }).summary).not.toContain("lgn_b");
    expect((logins as { summary: string }).summary).not.toContain("lgn_c");
    expect(await fw.handlers.get(JOB_KIND.summaryFlush)!(job(JOB_KIND.summaryFlush), ctl)).toMatchObject({ nothing: true });
    expect(await fw.handlers.get(JOB_KIND.approvalsSweep)!(job(JOB_KIND.approvalsSweep), ctl)).toMatchObject({ nothing: true });
  });

  it("start: recover, registry, skills, knowledge, MCP, channels, orchestrator, system routines, scheduler last", async () => {
    fw = fakeFactories();
    const w = wire(fw);
    fw.calls.length = 0;
    await w.start();
    expect(fw.calls).toEqual([
      "life:runtime.recover", "life:registry.sync", "life:registry.ensureChiefOfStaff", "life:registry.watch", "life:skills.refresh",
      "life:knowledge.syncRoutines", "life:mcp.connectAll", "life:mcp.serveTeamBotTools", "life:gateway.configure", "life:gateway.start",
      "life:embeddings.apply", "life:orchestrator.start", "life:scheduler.start",
    ]);
    const ids = [...fw.routines.keys()];
    expect(ids).toEqual(SYSTEM_ROUTINES.map((r) => systemRoutineId(r.kind)));
    const dream = fw.routines.get(systemRoutineId(JOB_KIND.memoryDream))!;
    expect(dream).toMatchObject({ instruction: "", job: { kind: JOB_KIND.memoryDream }, quietWhenNothing: true, trigger: { kind: "cron", expr: "30 3 * * *" } });
    expect(dream.name).toBe("Geheugenonderhoud");
    expect(dream).not.toHaveProperty("agentId");
  });

  it("start keeps the person's changes to system routines and is idempotent", async () => {
    fw = fakeFactories();
    const id = systemRoutineId(JOB_KIND.memoryDream);
    fw.routines.set(id, { id, name: "Mijn droom", trigger: { kind: "cron", expr: "0 2 * * *", tz: "Europe/Amsterdam" }, instruction: "", job: { kind: JOB_KIND.memoryDream, payload: {} }, budget: {}, catchUp: "run-once", wakePc: false, quietWhenNothing: true, enabled: false, createdAt: "2026-01-01T00:00:00Z" });
    const w = wire(fw);
    await w.start();
    await w.start();
    expect(fw.routines.get(id)).toMatchObject({ name: "Mijn droom", enabled: false });
    expect(fw.calls.filter((c) => c === "life:scheduler.start")).toHaveLength(1);
  });

  it("a failing optional start step is logged; a failing critical step fails the start", async () => {
    fw = fakeFactories({ failStart: "mcp.connectAll" });
    await wire(fw).start();
    // MCP servers connect in the background: the start does not wait for them, the failure is logged when it comes.
    await vi.waitFor(() => expect(logs.some((l) => l.includes("mcp.connect failed: mcp.connectAll broke"))).toBe(true));
    expect(fw.calls).toContain("life:scheduler.start");
    fw.fakes.close();
    fw = fakeFactories({ failStart: "orchestrator.start" });
    await expect(wire(fw).start()).rejects.toThrow("orchestrator.start broke");
    expect(fw.calls).not.toContain("life:scheduler.start");
  });

  it("stop: scheduler, orchestrator, running runs, runtime, channels, MCP, computer, watchers, memory", async () => {
    fw = fakeFactories();
    const w = wire(fw);
    await w.start();
    fw.calls.length = 0;
    await w.stop();
    expect(fw.calls).toEqual([
      "life:scheduler.stop", "life:orchestrator.stop", "life:runtime.stop:run_demo_month_report", "life:runtime.close", "life:gateway.stop",
      "life:notifier.close", "life:mcp.close", "life:computer.close", "life:registry.unwatch", "life:memory.flush",
    ]);
  });

  it("system routine names follow the saved locale", async () => {
    fw = fakeFactories();
    const db = Db.memory();
    const w = wireServices({ db, home, resourcesDir: home, factories: fw.factories, wakeTimer: false, log: () => {} });
    w.services.settings.save({ ...w.services.settings.get(), locale: "en" });
    await w.start();
    expect(fw.routines.get(systemRoutineId(JOB_KIND.memoryDream))?.name).toBe("Memory maintenance");
  });
});

describe("wireServices: Settings.locale", () => {
  it("a new locale renames the engine's routines at once, but keeps a name the person chose", async () => {
    fw = fakeFactories();
    const w = wire(fw);
    await w.start();
    const dream = systemRoutineId(JOB_KIND.memoryDream);
    const summary = systemRoutineId(JOB_KIND.summaryFlush);
    expect(fw.routines.get(dream)?.name).toBe("Geheugenonderhoud");
    fw.routines.set(summary, { ...fw.routines.get(summary)!, name: "Mijn ochtendmail" });
    fw.calls.length = 0;
    w.services.settings.save({ ...w.services.settings.get(), locale: "en" });
    expect(fw.routines.get(dream)?.name).toBe("Memory maintenance");
    expect(fw.routines.get(summary)?.name).toBe("Mijn ochtendmail");
    expect(fw.calls).toContain("life:knowledge.syncRoutines");
    // Saving without a language change renames nothing.
    fw.calls.length = 0;
    w.services.settings.save({ ...w.services.settings.get(), theme: "dark" });
    expect(fw.calls).not.toContain("life:knowledge.syncRoutines");
  });

  it("an older install with routine names in another language gets them in Settings.locale on start", async () => {
    fw = fakeFactories();
    const id = systemRoutineId(JOB_KIND.memoryDream);
    fw.routines.set(id, { id, name: "Memory maintenance", trigger: { kind: "cron", expr: "30 3 * * *", tz: "Europe/Amsterdam" }, instruction: "", job: { kind: JOB_KIND.memoryDream, payload: {} }, budget: {}, catchUp: "run-once", wakePc: false, quietWhenNothing: true, enabled: false, createdAt: "2026-01-01T00:00:00Z" });
    await wire(fw).start();
    expect(fw.routines.get(id)).toMatchObject({ name: "Geheugenonderhoud", enabled: false });
  });
});

describe("loadPackageFactories", () => {
  it("names every missing factory instead of failing later at first use", async () => {
    const file = join(home, "partial.mjs");
    writeFileSync(file, "export const factories = { createAuditLog() {}, createVault() {} };\n");
    const err = await loadPackageFactories(pathToFileURL(file).href).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain("createBudgetService");
    expect((err as Error).message).not.toContain("createVault,");
  });

  it("accepts a module that exports all of them", async () => {
    const file = join(home, "full.mjs");
    writeFileSync(file, `export const factories = { ${FACTORY_NAMES.map((n) => `${n}() {}`).join(", ")} };\n`);
    const f = await loadPackageFactories(pathToFileURL(file).href);
    expect(Object.keys(f).sort()).toEqual([...FACTORY_NAMES].sort());
  });
});
