import { join } from "node:path";
import type { GenerateRequest, Notifier, RunRequest } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { createAgentRegistry, createOrchestrator, createThreadStore, type OrchestratorLimits } from "../src/index.ts";
import { createFakeModels, createFakeRuntime, createFakeScheduler, newDb, reply, tempHome, type TurnReply } from "./fakes.ts";

type Script = (req: RunRequest, n: number) => TurnReply | Promise<TurnReply>;

function setup(script: Script, opts: { models?: (req: GenerateRequest) => unknown; limits?: Partial<OrchestratorLimits>; db?: ReturnType<typeof newDb>; home?: string } = {}) {
  const home = opts.home ?? tempHome();
  const { db, events } = opts.db ?? newDb();
  const registry = createAgentRegistry({ db, events, agentsDir: join(home, "agents") });
  const chief = registry.ensureChiefOfStaff();
  const seo = registry.installTemplate("seo");
  const content = registry.installTemplate("content");
  const scheduler = createFakeScheduler();
  const runtime = createFakeRuntime(events, script);
  const notes: Parameters<Notifier["notify"]>[0][] = [];
  const models = opts.models ? createFakeModels(opts.models) : undefined;
  const orch = createOrchestrator({
    db, events, registry, runtime, scheduler,
    notifier: { notify: (n) => notes.push(n) },
    ...(models ? { models } : {}),
    ...(opts.limits ? { limits: opts.limits } : {}),
  });
  return { db, events, home, registry, chief, seo, content, scheduler, runtime, notes, models, orch };
}

const ctx = (req: RunRequest) => (req.context ?? []).join("\n");
const done = (summary = "Gedaan.", evidence: unknown[] = [{ claim: "Pagina gecontroleerd", value: "200 OK", sourceKind: "tool" }]) =>
  reply({ outcome: "succeeded", summary, evidence });

describe("Orchestrator.submit", () => {
  it("classifies with a cheap model, gives the task to the chief by default and runs it as a durable job", async () => {
    const s = setup(() => done("Titel aangepast.", [{ claim: "Nieuwe titel live", value: "https://example.com/", sourceKind: "tool" }]), {
      models: (req) =>
        req.responseSchema && req.system?.includes("task contract")
          ? { title: "Titel aanpassen", type: "page-meta", doneWhen: ["Nieuwe titel staat live"], requiredEvidence: ["URL van de pagina"], workAlone: false, resources: ["site:example.com/page:/"] }
          : { verdict: "pass", missing: [], reason: "ok" },
    });
    const task = await s.orch.submit({ text: "Pas de titel van de homepage aan", attachments: [] }, "user");
    expect(task.ownerAgentId).toBe(s.chief.id);
    expect(task.type).toBe("page-meta");
    expect(task.doneWhen).toEqual(["Nieuwe titel staat live"]);
    expect(task.claims).toEqual(["site:example.com/page:/"]);
    expect(s.models?.calls[0]?.role).toBe("cheap");
    expect([...s.scheduler.jobs.values()][0]).toMatchObject({ queue: "tasks", kind: "task.run" });
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.status).toBe("done");
    expect(final.result?.outcome).toBe("succeeded");
    expect(final.result?.evidence[0]?.claim).toBe("Nieuwe titel live");
    expect(final.usage.costUsd).toBeGreaterThan(0);
    expect(s.runtime.calls[0]?.task?.id).toBe(task.id);
    expect(ctx(s.runtime.calls[0]!)).toContain("Nieuwe titel staat live");
    expect(s.orch.steps(task.id).map((x) => x.step)).toEqual(["understand", "research", "plan", "verify", "report"]);
    expect(s.notes[0]?.reason).toBe("summary");
    expect(s.scheduler.errors).toEqual([]);
  });

  it("accepts 'nothing needed' as a result and stays quiet", async () => {
    const s = setup(() => reply({ outcome: "nothing-needed", summary: "Posities zijn stabiel; niets veranderen.", evidence: [{ claim: "Positie 3, ongewijzigd 28 dagen", sourceKind: "api" }] }));
    const task = await s.orch.submit({ text: "Controleer de posities", toAgentId: s.seo.id, doneWhen: ["Posities gecontroleerd"], attachments: [] }, "user");
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.status).toBe("done");
    expect(final.result?.outcome).toBe("nothing-needed");
    expect(s.notes.every((n) => n.reason !== "needs-you")).toBe(true);
    expect(s.runtime.calls).toHaveLength(1);
  });

  it("parses the final text from Run.output when the runtime provides it", async () => {
    const s = setup(() => ({ ...done(), useOutputField: true }));
    const task = await s.orch.submit({ text: "Doe iets", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.result?.outcome).toBe("succeeded");
  });
});

describe("delegation", () => {
  const chiefDelegates = (subtasks: unknown[]): Script => (req) => {
    if (req.agent.slug === "chief-of-staff") {
      if (ctx(req).includes("The colleagues you delegated to have finished")) return done("Alles samengevoegd.");
      return reply({ outcome: "delegate", summary: "Verdeeld", plan: ["seo", "content"], subtasks });
    }
    return done(`${req.agent.slug} klaar`);
  };

  it("creates subtasks with one owner each, waits durably for all of them and consolidates", async () => {
    const s = setup(chiefDelegates([
      { agent: "seo", title: "Zoekwoorden", goal: "Zoek zoekwoorden", doneWhen: ["Lijst"], claims: ["site:a/page:/x"] },
      { agent: "content", title: "Tekst", goal: "Schrijf tekst", claims: ["site:a/page:/y"] },
    ]));
    const task = await s.orch.submit({ text: "Nieuwe landingspagina", attachments: [] }, "user");
    await s.scheduler.idle();
    const subs = s.orch.subtasks(task.id);
    expect(subs.map((x) => x.ownerAgentId).sort()).toEqual([s.seo.id, s.content.id].sort());
    expect(subs.every((x) => x.status === "done" && x.createdBy === s.chief.id && x.parentTaskId === task.id)).toBe(true);
    expect(subs.find((x) => x.ownerAgentId === s.seo.id)?.claims).toEqual(["site:a/page:/x"]);
    const final = s.orch.getTask(task.id)!;
    expect(final.status).toBe("done");
    expect(final.result?.summary).toBe("Alles samengevoegd.");
    const steps = s.orch.steps(task.id).map((x) => x.step);
    for (const step of ["understand", "research", "plan", "delegate", "verify", "report"]) expect(steps).toContain(step);
    const consolidation = s.runtime.calls.filter((c) => c.agent.slug === "chief-of-staff").at(-1)!;
    expect(ctx(consolidation)).toContain("seo klaar");
    expect(ctx(consolidation)).toContain("content klaar");
    expect(s.notes.filter((n) => !n.link?.includes(task.id))).toHaveLength(0);
  });

  it("refuses delegation to agents outside mayContact and lets the chief do it itself", async () => {
    const s = setup((req, n) => {
      if (req.agent.slug !== "chief-of-staff") return done();
      if (ctx(req).includes("Your delegation was refused")) return done("Zelf gedaan.");
      return reply({ outcome: "delegate", summary: "x", subtasks: [{ agent: "content", title: "t", goal: "g" }] });
    });
    s.registry.upsert({ ...s.chief, access: { ...s.chief.access, mayContact: { agents: ["seo"], user: true, external: false } } });
    const task = await s.orch.submit({ text: "Schrijf een tekst", attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.subtasks(task.id)).toHaveLength(0);
    expect(s.orch.getTask(task.id)?.result?.summary).toBe("Zelf gedaan.");
    expect(ctx(s.runtime.calls[1]!)).toContain('you may not hand work to "content"');
  });

  it("does not let a specialist hand work to colleagues when told to work alone (OMB #6103)", async () => {
    const s = setup((req) => {
      if (ctx(req).includes("Your delegation was refused")) return done("Zelf afgemaakt.");
      return reply({ outcome: "delegate", summary: "x", subtasks: [{ agent: "content", title: "t", goal: "g" }] });
    }, { models: (req) => (req.system?.includes("task contract") ? { title: "Alleen", type: "general", workAlone: true } : { verdict: "pass" }) });
    s.registry.upsert({ ...s.seo, autonomy: 3 });
    const task = await s.orch.submit({ text: "Doe dit alleen, zonder collega's", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.subtasks(task.id)).toHaveLength(0);
    expect(s.orch.getTask(task.id)?.result?.summary).toBe("Zelf afgemaakt.");
    expect(ctx(s.runtime.calls[0]!)).toContain("Work alone requested: yes");
  });

  it("rejects two subtasks that change the same resource", async () => {
    const s = setup((req) => {
      if (req.agent.slug !== "chief-of-staff") return done();
      if (ctx(req).includes("Your delegation was refused")) return done("Opgelost.");
      return reply({ outcome: "delegate", summary: "x", subtasks: [
        { agent: "seo", title: "A", goal: "a", claims: ["site:a/page:/"] },
        { agent: "content", title: "B", goal: "b", claims: ["site:a/page:/"] },
      ] });
    });
    const task = await s.orch.submit({ text: "Verbeter de homepage", attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.subtasks(task.id)).toHaveLength(0);
    expect(ctx(s.runtime.calls[1]!)).toContain("both change site:a/page:/");
  });
});

describe("verify", () => {
  it("sends work back once when required evidence is missing, then accepts", async () => {
    const s = setup((req, n) => (n === 1 ? reply({ outcome: "succeeded", summary: "Klaar", evidence: [] }) : done("Klaar met bewijs", [{ claim: "Screenshot van de pagina", ref: "file:shot.png", sourceKind: "tool" }])));
    const task = await s.orch.submit({ text: "Maak een screenshot", toAgentId: s.seo.id, attachments: [] }, "user");
    s.db.run("UPDATE orch_tasks SET json = json_set(json, '$.requiredEvidence', json('[\"screenshot pagina\"]')) WHERE id = ?", [task.id]);
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.result?.outcome).toBe("succeeded");
    expect(s.runtime.calls).toHaveLength(2);
    expect(ctx(s.runtime.calls[1]!)).toContain("was sent back once");
    expect(s.orch.steps(task.id).map((x) => x.step)).toContain("rework");
  });

  it("reports 'partially' honestly when the rework still misses the contract", async () => {
    const s = setup(() => reply({ outcome: "succeeded", summary: "Klaar", evidence: [] }), {
      models: (req) => (req.system?.includes("task contract") ? { title: "Rapport", type: "report", doneWhen: ["Rapport met cijfers"], requiredEvidence: ["cijfers uit analytics"] } : { verdict: "fail", missing: ["cijfers"], reason: "geen data" }),
    });
    const task = await s.orch.submit({ text: "Maak een rapport", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.status).toBe("done");
    expect(final.result?.outcome).toBe("partially");
    expect(s.runtime.calls).toHaveLength(2);
    expect(s.notes[0]?.reason).toBe("important-change");
  });
});

describe("stuck ladder", () => {
  it("retries, tries another approach, asks a colleague, then asks the user, and continues on the answer", async () => {
    let consulted = false;
    const s = setup((req) => {
      if (req.task?.type === "consult") {
        consulted = true;
        return reply({ outcome: "succeeded", summary: "Gebruik de sitemap.", evidence: [] });
      }
      if (ctx(req).includes("Answer: Gebruik staging")) return done("Gelukt via staging.");
      if (ctx(req).includes("Gebruik de sitemap.")) return reply({ outcome: "stuck", summary: "Geen toegang tot de server", question: "Mag ik staging gebruiken?" });
      return new Error("tool timeout");
    });
    const task = await s.orch.submit({ text: "Crawl de site", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    let cur = s.orch.getTask(task.id)!;
    expect(consulted).toBe(true);
    expect(cur.status).toBe("waiting-user");
    expect(s.orch.state(task.id).question).toBe("Mag ik staging gebruiken?");
    expect(s.notes.some((n) => n.reason === "needs-you" && n.body === "Mag ik staging gebruiken?")).toBe(true);
    const ladder = s.orch.steps(task.id).map((x) => x.step).filter((x) => x.startsWith("ladder:"));
    expect(ladder).toEqual(["ladder:retry", "ladder:other-approach", "ladder:ask-colleague", "ladder:ask-user"]);
    expect(ctx(s.runtime.calls[1]!)).toContain("tool timeout");
    expect(ctx(s.runtime.calls[2]!)).toContain("clearly different way");
    const consult = s.orch.subtasks(task.id).find((x) => x.type === "consult")!;
    expect(consult.ownerAgentId).toBe(s.chief.id);

    await s.orch.answer(task.id, "Gebruik staging");
    await s.scheduler.idle();
    cur = s.orch.getTask(task.id)!;
    expect(cur.status).toBe("done");
    expect(cur.result?.summary).toBe("Gelukt via staging.");
  });

  it("fails honestly when the agent may not contact the user", async () => {
    const s = setup((req) => (req.task?.type === "consult" ? reply({ outcome: "succeeded", summary: "Geen idee", evidence: [] }) : new Error("kapot")));
    s.registry.upsert({ ...s.seo, access: { ...s.seo.access, mayContact: { agents: [], user: false, external: false } } });
    const task = await s.orch.submit({ text: "Doe iets", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.status).toBe("failed");
    expect(final.result?.outcome).toBe("failed");
    expect(s.orch.subtasks(task.id)).toHaveLength(0);
  });

  it("does not leave the chief idle after its own failed turn (OMB #6422)", async () => {
    const s = setup((req, n) => (n === 1 ? new Error("provider 529") : done("Toch gelukt.")));
    const task = await s.orch.submit({ text: "Plan de week", attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("done");
    expect(s.runtime.calls.every((c) => c.agent.isChiefOfStaff)).toBe(true);
  });
});

describe("claims", () => {
  it("makes a second task wait until the first releases the resource", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((r) => (releaseFirst = r));
    const s = setup(async (req) => {
      order.push(req.task!.title);
      if (req.task!.title === "Eerste") await gate;
      return done(req.task!.title);
    }, {
      models: (req) => (req.system?.includes("task contract") ? { title: String((req.messages[0]?.parts[0] as { text: string }).text), resources: ["site:a/page:/"] } : { verdict: "pass" }),
    });
    const first = await s.orch.submit({ text: "Eerste", toAgentId: s.seo.id, attachments: [] }, "user");
    await new Promise((r) => setTimeout(r, 20));
    const second = await s.orch.submit({ text: "Tweede", toAgentId: s.content.id, attachments: [] }, "user");
    await s.scheduler.idle().catch(() => undefined);
    await new Promise((r) => setTimeout(r, 20));
    expect(s.orch.getTask(second.id)?.status).toBe("blocked");
    expect(s.orch.claim(second.id, ["site:b/x"]).ok).toBe(true);
    expect(s.orch.claim(second.id, ["site:a/page:/"])).toMatchObject({ ok: false, heldByTaskId: first.id });
    releaseFirst();
    await s.scheduler.idle();
    expect(s.orch.getTask(first.id)?.status).toBe("done");
    expect(s.orch.getTask(second.id)?.status).toBe("done");
    expect(order).toEqual(["Eerste", "Tweede"]);
  });
});

describe("control and recovery", () => {
  it("re-enqueues unfinished tasks on startup and finishes them", async () => {
    const home = tempHome();
    const shared = newDb();
    const first = setup(() => new Promise(() => undefined), { db: shared, home });
    const task = await first.orch.submit({ text: "Lang werk", toAgentId: first.seo.id, attachments: [] }, "user");
    await new Promise((r) => setTimeout(r, 20));
    expect(first.orch.getTask(task.id)?.status).toBe("running");
    await first.scheduler.stop();

    const second = setup(() => done("Na herstart klaar."), { db: shared, home });
    expect(second.orch.start({ watchdogMs: 0 }).recovered).toBe(1);
    await second.scheduler.idle();
    expect(second.orch.getTask(task.id)?.status).toBe("done");
    expect(second.orch.getTask(task.id)?.result?.summary).toBe("Na herstart klaar.");
    second.orch.stop();
  });

  it("recovers a parent waiting on subtasks after a restart", async () => {
    const home = tempHome();
    const shared = newDb();
    const script: Script = (req) => {
      if (req.agent.slug === "chief-of-staff") {
        return ctx(req).includes("The colleagues you delegated to have finished")
          ? done("Samengevoegd.")
          : reply({ outcome: "delegate", summary: "x", subtasks: [{ agent: "seo", title: "Deel", goal: "doe deel" }] });
      }
      return new Promise(() => undefined);
    };
    const first = setup(script, { db: shared, home });
    const task = await first.orch.submit({ text: "Groot werk", attachments: [] }, "user");
    await new Promise((r) => setTimeout(r, 30));
    expect(first.orch.subtasks(task.id)).toHaveLength(1);
    await first.scheduler.stop();

    const second = setup((req) => (req.agent.slug === "seo" ? done("Deel klaar.") : script(req, 0)), { db: shared, home });
    second.orch.start({ watchdogMs: 0 });
    await second.scheduler.idle();
    expect(second.orch.getTask(task.id)?.status).toBe("done");
    expect(second.orch.getTask(task.id)?.result?.summary).toBe("Samengevoegd.");
    second.orch.stop();
  });

  it("sweep() wakes a parent whose wake-up signal was lost", async () => {
    const s = setup((req) => (req.agent.slug === "chief-of-staff"
      ? ctx(req).includes("have finished") ? done("ok") : reply({ outcome: "delegate", summary: "x", subtasks: [{ agent: "seo", title: "Deel", goal: "g" }] })
      : done()));
    const original = s.scheduler.signal.bind(s.scheduler);
    let drop = true;
    s.scheduler.signal = (on) => (drop && on.endsWith(":children") ? ((drop = false), 1) : original(on));
    const task = await s.orch.submit({ text: "Werk", attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("running");
    expect(s.orch.sweep()).toBe(1);
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("done");
  });

  it("sweep() re-enqueues a stalled turn but not a job still waiting in the scheduler's queue", async () => {
    const s = setup(() => new Promise(() => undefined), { limits: { staleMs: 0 } });
    const stalled = await s.orch.submit({ text: "A", toAgentId: s.seo.id, attachments: [] }, "user");
    await new Promise((r) => setTimeout(r, 20));
    await s.scheduler.stop();
    const queued = await s.orch.submit({ text: "B", toAgentId: s.content.id, attachments: [] }, "user");
    await new Promise((r) => setTimeout(r, 5));
    expect(s.orch.getTask(queued.id)?.status).toBe("queued");
    const queuedGen = s.orch.state(queued.id).gen;
    expect(s.orch.sweep()).toBe(1);
    expect(s.orch.state(queued.id).gen).toBe(queuedGen);
    expect(s.orch.state(stalled.id).gen).toBe(2);
  });

  it("cancels a task with its subtasks and pauses/resumes", async () => {
    const s = setup((req) => (req.agent.slug === "chief-of-staff"
      ? reply({ outcome: "delegate", summary: "x", subtasks: [{ agent: "seo", title: "Deel", goal: "g", claims: ["site:z/"] }] })
      : new Promise(() => undefined)));
    const task = await s.orch.submit({ text: "Werk", attachments: [] }, "user");
    await new Promise((r) => setTimeout(r, 30));
    const [sub] = s.orch.subtasks(task.id);
    await s.orch.cancel(task.id);
    expect(s.orch.getTask(task.id)?.status).toBe("cancelled");
    expect(s.orch.getTask(sub!.id)?.status).toBe("cancelled");
    expect(s.runtime.stopped).toHaveLength(1);
    expect(s.orch.claim((await s.orch.submit({ text: "Ander werk", toAgentId: s.content.id, attachments: [] }, "user")).id, ["site:z/"]).ok).toBe(true);

    const t2 = await s.orch.submit({ text: "Pauzeerbaar", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.orch.pause(t2.id);
    expect(s.orch.getTask(t2.id)?.status).toBe("paused");
    expect(s.orch.recover()).toBeGreaterThanOrEqual(0);
    expect(s.orch.getTask(t2.id)?.status).toBe("paused");
    await s.orch.resume(t2.id);
    expect(s.orch.getTask(t2.id)?.status).toBe("queued");
  });

  it("waits for an approval-paused run and continues when it finishes", async () => {
    const s = setup(() => ({ text: "", status: "waiting-approval" }));
    const task = await s.orch.submit({ text: "Publiceer", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("waiting-approval");
    expect(s.orch.recover()).toBe(1);
    await s.scheduler.idle();
    expect(s.runtime.calls).toHaveLength(1);
    const st = s.orch.state(task.id);
    const run = { id: st.currentRunId!, agentId: s.seo.id, taskId: task.id, model: "fake:model", status: "succeeded" as const, skillsLoaded: [], usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, startedAt: "t" };
    s.events.publish({ type: "run.text", agentId: s.seo.id, taskId: task.id, runId: run.id, data: { delta: done("Gepubliceerd na akkoord.").text, messageId: "msg_1" } });
    s.events.publish({ type: "run.finished", agentId: s.seo.id, taskId: task.id, runId: run.id, data: run });
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("done");
    expect(s.orch.getTask(task.id)?.result?.summary).toBe("Gepubliceerd na akkoord.");
  });

  it("pauses instead of continuing when the budget is reached", async () => {
    const home = tempHome();
    const { db, events } = newDb();
    const registry = createAgentRegistry({ db, events, agentsDir: join(home, "agents") });
    registry.ensureChiefOfStaff();
    const scheduler = createFakeScheduler();
    const runtime = createFakeRuntime(events, () => done());
    const notes: { reason: string }[] = [];
    const orch = createOrchestrator({ db, events, registry, runtime, scheduler, budget: { allow: () => false }, notifier: { notify: (n) => notes.push(n) } });
    const task = await orch.submit({ text: "Duur werk", attachments: [] }, "user");
    await scheduler.idle();
    expect(orch.getTask(task.id)?.status).toBe("paused");
    expect(runtime.calls).toHaveLength(0);
    expect(notes[0]?.reason).toBe("needs-you");
  });
});

describe("goal review and chat", () => {
  it("closes an on-track goal review without a model turn", async () => {
    const s = setup(() => done());
    s.orch.goals.upsert({ id: "gol_9", title: "Verkeer", ownerAgentId: s.seo.id, kpis: [{ id: "kpi_c", name: "clicks", unit: "", target: 1000, direction: "up", measure: "gsc:clicks" }], status: "active", reviewCron: "0 8 * * 1", milestones: [], description: "", createdAt: "x", updatedAt: "x" });
    s.orch.goals.recordReading({ goalId: "gol_9", kpiId: "kpi_c", value: 100, at: "2026-01-01T00:00:00.000Z", source: { kind: "api", at: "2026-01-01T00:00:00.000Z" } });
    s.orch.goals.recordReading({ goalId: "gol_9", kpiId: "kpi_c", value: 150, at: "2026-02-01T00:00:00.000Z", source: { kind: "api", at: "2026-02-01T00:00:00.000Z" } });
    const routine = s.scheduler.routines()[0]!;
    const task = await s.orch.submit({ text: routine.instruction, toAgentId: routine.agentId, type: routine.taskType!, attachments: [] }, "user");
    expect(task.goalId).toBe("gol_9");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.result?.outcome).toBe("nothing-needed");
    expect(s.runtime.calls).toHaveLength(0);

    s.orch.goals.recordReading({ goalId: "gol_9", kpiId: "kpi_c", value: 90, at: "2026-03-01T00:00:00.000Z", source: { kind: "api", at: "2026-03-01T00:00:00.000Z" } });
    const t2 = await s.orch.submit({ text: routine.instruction, toAgentId: routine.agentId, type: "goal-review", attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.runtime.calls).toHaveLength(1);
    expect(ctx(s.runtime.calls[0]!)).toContain("off-track");
    expect(s.orch.getTask(t2.id)?.status).toBe("done");
  });

  it("chats in a thread with the chief of staff and keeps the history", async () => {
    const s = setup((req, n) => ({ text: n === 1 ? "Hallo! Waarmee kan ik helpen?" : "Dat plan ik in." }));
    const first = await s.orch.chat({ text: "Hoi" });
    expect(first.run.agentId).toBe(s.chief.id);
    const second = await s.orch.chat({ text: "Plan een overleg", threadId: first.threadId });
    expect(second.threadId).toBe(first.threadId);
    const msgs = createThreadStore({ db: s.db }).messages(first.threadId);
    expect(msgs.map((m) => [m.role, m.text])).toEqual([
      ["user", "Hoi"], ["agent", "Hallo! Waarmee kan ik helpen?"], ["user", "Plan een overleg"], ["agent", "Dat plan ik in."],
    ]);
    expect(ctx(s.runtime.calls[1]!)).toContain("agent: Hallo! Waarmee kan ik helpen?");
    expect(s.runtime.calls[1]?.threadId).toBe(first.threadId);
    expect(s.registry.status(s.chief.id).state).toBe("idle");
  });
});

describe("agent tools", () => {
  it("lets the chief create a durable task from a chat that reports back in the same thread", async () => {
    let created: { taskId: string } | undefined;
    const s = setup(async (req) => {
      if (!req.task && req.agent.isChiefOfStaff) {
        const tool = s.orch.tools().find((x) => x.descriptor.id === "task_create")!;
        created = (await tool.handler({ text: "Audit van de homepage", toAgent: "seo", doneWhen: ["Audit met cijfers"] }, { agent: req.agent, runId: "run_chat" })) as { taskId: string };
        return { text: "Ik heb de SEO-specialist gevraagd een audit te doen." };
      }
      return done("Audit klaar: 3 problemen.");
    });
    const { threadId } = await s.orch.chat({ text: "Kun je de homepage laten checken?" });
    await s.scheduler.idle();
    const task = s.orch.getTask(created!.taskId)!;
    expect(task.ownerAgentId).toBe(s.seo.id);
    expect(task.createdBy).toBe(s.chief.id);
    expect(task.status).toBe("done");
    const texts = createThreadStore({ db: s.db }).messages(threadId).map((m) => m.text);
    expect(texts.at(-1)).toBe("Audit klaar: 3 problemen.");
  });

  it("enforces mayContact and refuses task_create inside a task", async () => {
    const s = setup(() => done());
    const tool = s.orch.tools().find((x) => x.descriptor.id === "task_create")!;
    await expect(tool.handler({ text: "Schrijf iets", toAgent: "content" }, { agent: s.seo, runId: "run_1" })).rejects.toThrow(/may not hand work/);
    await expect(tool.handler({ text: "x", toAgent: "content" }, { agent: s.chief, runId: "run_1", taskId: "tsk_1" })).rejects.toThrow(/delegate/);
    const ok = (await tool.handler({ text: "Vraag aan chef" , toAgent: "chief-of-staff" }, { agent: s.seo, runId: "run_1" })) as { owner: string };
    expect(ok.owner).toBe("chief-of-staff");
    expect(s.orch.tools().every((x) => x.descriptor.description.length > 20)).toBe(true);
  });

  it("resource_claim reports who holds a resource", async () => {
    const s = setup(() => new Promise(() => undefined));
    const a = await s.orch.submit({ text: "A", toAgentId: s.seo.id, attachments: [] }, "user");
    const b = await s.orch.submit({ text: "B", toAgentId: s.content.id, attachments: [] }, "user");
    const tool = s.orch.tools().find((x) => x.descriptor.id === "resource_claim")!;
    expect(await tool.handler({ resources: ["site:q/page:/"] }, { agent: s.seo, runId: "r", taskId: a.id })).toMatchObject({ ok: true });
    expect(await tool.handler({ resources: ["site:q/page:/"] }, { agent: s.content, runId: "r", taskId: b.id })).toMatchObject({ ok: false, heldBy: "seo" });
    expect(s.orch.getTask(a.id)?.claims).toEqual(["site:q/page:/"]);
  });
});

describe("runtime edge cases", () => {
  it("pauses the task and tells the user when the runtime ends a turn paused (budget or usage limit)", async () => {
    const s = setup(() => ({ text: "", status: "paused", error: "Budget limit reached", ended: true }));
    const task = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("paused");
    expect(s.scheduler.parked()).toHaveLength(0);
    expect(s.notes.some((n) => n.reason === "needs-you" && n.body === "Budget limit reached")).toBe(true);
  });

  it("gives the user's answer a turn even when the question came on the last turn", async () => {
    const s = setup((req, n) => (n === 1 ? reply({ outcome: "ask-user", summary: "Vraag", question: "Welke site?" }) : done("Gedaan voor site A.")), { limits: { maxTurns: 1 } });
    const task = await s.orch.submit({ text: "Pas de site aan", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("waiting-user");
    await s.orch.answer(task.id, "Site A");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.result?.summary).toBe("Gedaan voor site A.");
    expect(s.runtime.calls).toHaveLength(2);
    await expect(s.orch.answer(task.id, "Nog iets")).rejects.toThrow(/not waiting for an answer/);
  });

  it("resume() does not start a second turn while one is in progress", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = setup(async () => {
      await gate;
      return done();
    });
    const task = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    await new Promise((r) => setTimeout(r, 20));
    expect(s.orch.getTask(task.id)?.status).toBe("running");
    await s.orch.resume(task.id);
    release();
    await s.scheduler.idle();
    expect(s.runtime.calls).toHaveLength(1);
    expect(s.orch.getTask(task.id)?.status).toBe("done");
  });

  it("does not create subtasks under a parent that is no longer active", async () => {
    const s = setup(() => new Promise(() => undefined));
    const parent = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.orch.cancel(parent.id);
    await expect(s.orch.submit({ text: "Deel", toAgentId: s.content.id, attachments: [] }, s.seo.id, { parentTaskId: parent.id })).rejects.toThrow(/not active/);
    expect(s.orch.subtasks(parent.id)).toHaveLength(0);
  });

  it("does not report an answer without a structured result as succeeded", async () => {
    const s = setup(() => ({ text: "Ik heb het gedaan, denk ik." }));
    const task = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.status).toBe("done");
    expect(final.result?.outcome).toBe("partially");
    expect(s.runtime.calls).toHaveLength(2);
    expect(ctx(s.runtime.calls[1]!)).toContain("was sent back once");
  });

  it("task_create reports back in the thread of the chat turn that called it", async () => {
    const s = setup(() => done("Klaar."));
    const threads = createThreadStore({ db: s.db });
    const a = threads.create(s.chief.id, "A");
    const b = threads.create(s.chief.id, "B");
    const usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 };
    for (const [id, threadId] of [["run_a", a.id], ["run_b", b.id]] as const) {
      s.events.publish({ type: "run.started", agentId: s.chief.id, runId: id, data: { id, agentId: s.chief.id, threadId, model: "fake", status: "running", skillsLoaded: [], usage, startedAt: "t" } });
    }
    const tool = s.orch.tools().find((x) => x.descriptor.id === "task_create")!;
    await tool.handler({ text: "Audit van de homepage", toAgent: "seo" }, { agent: s.chief, runId: "run_a" });
    await s.scheduler.idle();
    expect(threads.messages(a.id).at(-1)?.text).toBe("Klaar.");
    expect(threads.messages(b.id)).toHaveLength(0);
  });
});
