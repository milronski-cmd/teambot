import { join } from "node:path";
import {
  ChangeRecord,
  newId,
  waitKey,
  type AgentDefinition,
  type EventBus,
  type GenerateRequest,
  type NotificationInput,
  type RecordedCall,
  type Run,
  type RunRequest,
  type SkillMeta,
  type SkillService,
  type TeamBotEvent,
  type ToolContext,
} from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { chatQuestions, createAgentRegistry, createOrchestrator, createThreadStore, Understanding, type OrchestratorLimits } from "../src/index.ts";
import { approval, createClock, createFakeModels, createFakeRuntime, createFakeScheduler, ev, newDb, tempHome, tick, type TurnScript } from "./fakes.ts";

type Script = (req: RunRequest, n: number, run: Run) => TurnScript | Promise<TurnScript>;
type Budget = { allow(agentId: string): boolean; spent(scope: { agentId?: string; period: "day" | "month" }): number };

const HOUR = 3_600_000;

function setup(
  script: Script,
  opts: { models?: (req: GenerateRequest) => unknown; limits?: Partial<OrchestratorLimits>; db?: ReturnType<typeof newDb>; home?: string; budget?: Budget; clock?: ReturnType<typeof createClock>; locale?: () => "nl" | "en"; skills?: Pick<SkillService, "list">; changes?: ChangeRecord[] } = {},
) {
  const home = opts.home ?? tempHome();
  const { db, events } = opts.db ?? newDb();
  const clock = opts.clock ?? createClock();
  const seen: TeamBotEvent[] = [];
  events.subscribe((e) => void seen.push(e));
  const registry = createAgentRegistry({ db, events, agentsDir: join(home, "agents"), now: clock });
  const chief = registry.ensureChiefOfStaff();
  const seo = registry.installTemplate("seo");
  const content = registry.installTemplate("content");
  const scheduler = createFakeScheduler(clock);
  const runtime = createFakeRuntime(events, script, clock);
  const notes: NotificationInput[] = [];
  const models = opts.models ? createFakeModels(opts.models) : undefined;
  const threads = createThreadStore({ db, events, now: clock });
  const orch = createOrchestrator({
    db,
    events,
    registry,
    runtime,
    scheduler,
    threads,
    notifier: { notify: (n) => void notes.push(n) },
    now: clock,
    ...(models ? { models } : {}),
    ...(opts.limits ? { limits: opts.limits } : {}),
    ...(opts.budget ? { budget: opts.budget } : {}),
    ...(opts.locale ? { locale: opts.locale } : {}),
    ...(opts.skills ? { skills: opts.skills } : {}),
    ...(opts.changes
      ? { changes: { list: (f: { agentId?: string; status?: ChangeRecord["status"][] } = {}) => opts.changes!.filter((c) => (!f.agentId || c.agentId === f.agentId) && (!f.status || f.status.includes(c.status))) } }
      : {}),
  });
  return { db, events, seen, clock, home, registry, chief, seo, content, scheduler, runtime, notes, models, threads, orch };
}

const ctx = (req: RunRequest) => (req.context ?? []).join("\n");
/** Publishes a call of `toolId` in `run` and the gate's lasting refusal of it. */
const refuseTool = (events: EventBus, run: Run, toolId: string, blockedBy: "policy" | "person" | "login" = "policy") => {
  const id = newId("tcl");
  const scope = { agentId: run.agentId, runId: run.id, ...(run.taskId ? { taskId: run.taskId } : {}) };
  events.publish({ type: "run.tool.call", ...scope, data: { id, runId: run.id, agentId: run.agentId, toolId, input: { url: "https://rvo.nl" }, at: new Date().toISOString() } });
  events.publish({ type: "run.tool.result", ...scope, data: { callId: id, ok: false, gate: "denied", blockedBy, error: "policy forbids this action (read)", durationMs: 0, costUsd: 0 } });
};
const callTool = (events: EventBus, run: Run, toolId: string) => {
  const id = newId("tcl");
  const scope = { agentId: run.agentId, runId: run.id, ...(run.taskId ? { taskId: run.taskId } : {}) };
  events.publish({ type: "run.tool.call", ...scope, data: { id, runId: run.id, agentId: run.agentId, toolId, input: {}, at: new Date().toISOString() } });
  events.publish({ type: "run.tool.result", ...scope, data: { callId: id, ok: true, gate: "allowed", durationMs: 0, costUsd: 0 } });
};
const done = (summary = "Gedaan.", evidence = [ev("Pagina gecontroleerd", "tool", { value: "200 OK" })]): TurnScript => ({ report: { outcome: "succeeded", summary, evidence } });
const report = (r: Extract<TurnScript, { report?: unknown }>["report"]): TurnScript => ({ report: r! });
const never = () => new Promise<TurnScript>(() => undefined);
const toolCtx = (agent: AgentDefinition, runId: string, extra: { taskId?: string; calls?: RecordedCall[] } = {}): ToolContext => ({
  agent,
  runId,
  ...(extra.taskId ? { taskId: extra.taskId } : {}),
  reportCost() {},
  lookupCall: (id) => extra.calls?.find((c) => c.id === id),
});

describe("Orchestrator.submit", () => {
  it("classifies with a cheap model, gives the task to the chief by default and runs it as a durable job", async () => {
    const s = setup(() => done("Titel aangepast.", [ev("Nieuwe titel live", "tool", { value: "https://example.com/" })]), {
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
    expect(s.scheduler.jobs()[0]).toMatchObject({ queue: "tasks", kind: "task.run", agentId: s.chief.id });
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.status).toBe("done");
    expect(final.result?.outcome).toBe("succeeded");
    expect(final.result?.evidence[0]?.claim).toBe("Nieuwe titel live");
    expect(final.usage.costUsd).toBeGreaterThan(0.001);
    expect(s.runtime.calls[0]?.task?.id).toBe(task.id);
    expect(ctx(s.runtime.calls[0]!)).toContain("Nieuwe titel staat live");
    expect(ctx(s.runtime.calls[0]!)).toContain("task_report");
    expect(s.orch.steps(task.id).map((x) => x.step)).toEqual(["understand", "research", "plan", "verify", "report"]);
    const runId = s.runtime.calls.length && [...s.runtime.runs.values()][0]!.id;
    expect(s.orch.steps(task.id).find((x) => x.step === "plan")?.runId).toBe(runId);
    expect(s.orch.steps(task.id).find((x) => x.step === "report")?.runId).toBe(runId);
    expect(s.notes[0]?.reason).toBe("summary");
    expect(s.scheduler.signals).toContain(waitKey.task(task.id));
    expect(s.scheduler.errors).toEqual([]);
  });

  it("classifies into the task types of the active skills, so an SEO check gets type seo-audit and its skill", async () => {
    const skill = (id: string, types: string[], status = "active") => ({ id, description: `${id} skill. Use it for this work.`, requiredForTaskTypes: types, status }) as unknown as SkillMeta;
    const answers = ["SEO Audit", "content-rewrite"];
    const s = setup(() => done(), {
      skills: { list: () => [skill("seo-audit", ["seo-audit"]), skill("keywords-draft", ["keyword-research"], "shadow")] },
      models: (req) =>
        req.system?.includes("task contract") ? { title: "Taak", type: answers.shift(), doneWhen: [], requiredEvidence: [], workAlone: false, resources: [] } : { verdict: "pass", missing: [], reason: "ok" },
    });
    const audit = await s.orch.submit({ text: "Doe een SEO-check van example.nl", toAgentId: s.seo.id, attachments: [] }, "user");
    const call = s.models!.calls[0]!;
    expect(call.system).toContain("- `seo-audit`: seo-audit skill. Use it for this work.");
    expect(call.system).not.toContain("keyword-research");
    expect((call.responseSchema?.properties as Record<string, unknown>).type).not.toHaveProperty("enum");
    expect(audit.type).toBe("seo-audit");
    const other = await s.orch.submit({ text: "Herschrijf de ISDE-tekst", toAgentId: s.seo.id, attachments: [] }, "user");
    expect(other.type).toBe("general");
    await s.scheduler.idle();
    expect(ctx(s.runtime.calls[0]!)).toContain("so its skill is used: `seo-audit`, `general`");
  });

  it("falls back to type general for a type outside the skill list and keeps the rest of the contract", async () => {
    const skill = { id: "seo-audit", description: "SEO audit.", requiredForTaskTypes: ["seo-audit"], status: "active" } as unknown as SkillMeta;
    /** Checks the answer against the request's schema the way the gateway does: an enum or size violation is an error. */
    const strict = (req: GenerateRequest, answer: Record<string, unknown>) => {
      const props = (req.responseSchema?.properties ?? {}) as Record<string, { enum?: unknown[]; maxItems?: number; maxLength?: number }>;
      for (const [key, rule] of Object.entries(props)) {
        const v = answer[key];
        if (rule.enum && !rule.enum.includes(v)) return new Error(`structured output: ${key} is not one of ${rule.enum.join(", ")}`);
        if (rule.maxItems !== undefined && Array.isArray(v) && v.length > rule.maxItems) return new Error(`structured output: ${key} has too many items`);
        if (rule.maxLength !== undefined && typeof v === "string" && v.length > rule.maxLength) return new Error(`structured output: ${key} is too long`);
      }
      return answer;
    };
    const conditions = Array.from({ length: 9 }, (_, i) => `Voorwaarde ${i + 1}`);
    const s = setup(() => done(), {
      skills: { list: () => [skill] },
      models: (req) =>
        req.system?.includes("task contract")
          ? strict(req, { title: "SEO-check", type: "seo", doneWhen: conditions, requiredEvidence: ["GSC-cijfers"], resources: ["site:example.nl/page:/kopen"] })
          : { verdict: "pass", missing: [], reason: "ok" },
    });
    const task = await s.orch.submit({ text: "Doe een SEO-check van example.nl/kopen", toAgentId: s.seo.id, attachments: [] }, "user");
    expect(task.type).toBe("general");
    expect(task.title).toBe("SEO-check");
    expect(task.doneWhen).toEqual(conditions.slice(0, 8));
    expect(task.requiredEvidence).toEqual(["GSC-cijfers"]);
    expect(task.claims).toEqual(["site:example.nl/page:/kopen"]);
    await s.scheduler.idle();
  });

  it("checks a deliverable on the result itself and does not ask tool evidence for it", async () => {
    const draft = "Concepttekst met de bedragentabel";
    const s = setup(() => report({ outcome: "succeeded", summary: `${draft}:\n\n| Type | Bedrag |\n| Hybride | 2.500 |`, evidence: [] }), {
      models: (req) =>
        req.system?.includes("task contract")
          ? { title: "ISDE-tekst", type: "general", doneWhen: ["Tekst klaar voor review"], requiredEvidence: [draft], deliverables: [draft], workAlone: false, resources: [] }
          : { verdict: "pass", missing: [], reason: "ok" },
    });
    const task = await s.orch.submit({ text: "Schrijf een concepttekst over de ISDE-bedragen", toAgentId: s.seo.id, attachments: [] }, "user");
    expect(task.doneWhen).toEqual(["Tekst klaar voor review", draft]);
    expect(task.requiredEvidence).toEqual([]);
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.result?.outcome).toBe("succeeded");
    expect(s.orch.steps(task.id).some((x) => x.step === "rework")).toBe(false);
    expect(s.runtime.calls).toHaveLength(1);
    const verify = s.models!.calls.find((c) => c.system?.includes("task result meets its contract"));
    expect(verify?.system).toContain("needs no tool evidence");
  });

  it("accepts 'nothing needed' as a result and stays quiet", async () => {
    const s = setup(() => report({ outcome: "nothing-needed", summary: "Posities zijn stabiel; niets veranderen.", evidence: [ev("Positie 3, ongewijzigd 28 dagen", "api")] }));
    const task = await s.orch.submit({ text: "Controleer de posities", toAgentId: s.seo.id, doneWhen: ["Posities gecontroleerd"], attachments: [] }, "user");
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.status).toBe("done");
    expect(final.result?.outcome).toBe("nothing-needed");
    expect(s.notes.every((n) => n.reason !== "needs-you" && n.priority === "low")).toBe(true);
    expect(s.runtime.calls).toHaveLength(1);
  });

  it("recognises a request to work alone without a model (nl and en)", async () => {
    const s = setup(() => done());
    const nl = await s.orch.submit({ text: "Doe dit zelf, zonder collega's: herschrijf de intro", attachments: [] }, "user");
    const en = await s.orch.submit({ text: "Please do not delegate this, rewrite the intro", attachments: [] }, "user");
    const plain = await s.orch.submit({ text: "Pas alleen de homepage aan", attachments: [] }, "user");
    expect(s.orch.state(nl.id).understanding?.workAlone).toBe(true);
    expect(s.orch.state(en.id).understanding?.workAlone).toBe(true);
    expect(s.orch.state(plain.id).understanding?.workAlone).toBe(false);
    await s.scheduler.idle();
  });

  it("passes the user's memory to the classification call only", async () => {
    const s = setup(() => done(), { models: (req) => (req.system?.includes("task contract") ? { title: "Titel" } : { verdict: "pass" }) });
    const recalls: string[] = [];
    const scheduler = createFakeScheduler(s.clock);
    const orch = createOrchestrator({
      db: s.db, events: s.events, registry: s.registry, runtime: s.runtime, scheduler, models: s.models!, now: s.clock,
      memory: { contextFor: async (_a, q) => (recalls.push(q), ["Sites: example.com, voorbeeld.nl"]) },
    });
    await orch.submit({ text: "Verbeter de titels", attachments: [] }, "user");
    await scheduler.idle();
    expect(recalls).toEqual(["Verbeter de titels"]);
    expect(s.models?.calls[0]?.system).toContain("Sites: example.com, voorbeeld.nl");
    expect(s.runtime.calls.every((c) => !ctx(c).includes("voorbeeld.nl"))).toBe(true);
  });

  it("rejects an unknown thread, parent or agent with a ServiceError", async () => {
    const s = setup(() => done());
    await expect(s.orch.submit({ text: "x", threadId: "thr_none", attachments: [] }, "user")).rejects.toMatchObject({ status: 404 });
    await expect(s.orch.submit({ text: "x", toAgentId: "agt_none", attachments: [] }, "user")).rejects.toMatchObject({ status: 404 });
    await expect(s.orch.submit({ text: "x", parentTaskId: "tsk_none", attachments: [] }, "user")).rejects.toMatchObject({ status: 404 });
  });
});

describe("delegation", () => {
  const chiefDelegates = (subtasks: unknown[]): Script => (req) => {
    if (req.agent.slug === "chief-of-staff") {
      if (ctx(req).includes("The colleagues you delegated to have finished")) return done("Alles samengevoegd.");
      return report({ outcome: "delegate", summary: "Verdeeld", plan: ["seo", "content"], subtasks: subtasks as never });
    }
    return done(`${req.agent.slug} klaar`);
  };

  it("creates subtasks with one owner each, waits durably for each of them and consolidates", async () => {
    const s = setup(chiefDelegates([
      { agent: "seo", title: "Zoekwoorden", goal: "Zoek zoekwoorden", doneWhen: ["Lijst"], claims: ["site:a/page:/x"] },
      { agent: "content", title: "Tekst", goal: "Schrijf tekst", claims: ["site:a/page:/y"] },
    ]));
    const task = await s.orch.submit({ text: "Nieuwe landingspagina", attachments: [] }, "user");
    await s.scheduler.idle();
    const subs = s.orch.subtasks(task.id);
    expect(subs.map((x) => x.ownerAgentId)).toEqual([s.seo.id, s.content.id]);
    expect(subs.every((x) => x.status === "done" && x.createdBy === s.chief.id && x.parentTaskId === task.id)).toBe(true);
    expect(subs[0]?.claims).toEqual(["site:a/page:/x"]);
    const final = s.orch.getTask(task.id)!;
    expect(final.status).toBe("done");
    expect(final.result?.summary).toBe("Alles samengevoegd.");
    const steps = s.orch.steps(task.id).map((x) => x.step);
    for (const step of ["understand", "research", "plan", "delegate", "verify", "report"]) expect(steps).toContain(step);
    const consolidation = s.runtime.calls.filter((c) => c.agent.slug === "chief-of-staff").at(-1)!;
    expect(ctx(consolidation)).toContain("seo klaar");
    expect(ctx(consolidation)).toContain("content klaar");
    expect(s.notes.filter((n) => !n.link?.includes(task.id))).toHaveLength(0);
    for (const sub of subs) expect(s.scheduler.signals).toContain(waitKey.task(sub.id));
    expect(s.scheduler.errors).toEqual([]);
  });

  it("posts only the consolidated result in the thread, not the subtasks' results", async () => {
    const s = setup(chiefDelegates([{ agent: "seo", title: "Deel", goal: "doe deel" }]));
    const thread = s.threads.create(s.chief.id, "Werk");
    const task = await s.orch.submit({ text: "Groot werk", threadId: thread.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.subtasks(task.id)[0]?.threadId).toBe(thread.id);
    expect(s.threads.messages(thread.id).map((m) => m.text)).toEqual(["Alles samengevoegd."]);
  });

  describe("a lead may not call delegated work done while a subtask came back without its result", () => {
    const lazy = (lead: (req: RunRequest) => TurnScript): Script => (req) => {
      if (req.agent.slug === "chief-of-staff") {
        if (ctx(req).includes("The colleagues you delegated to have finished") || ctx(req).includes("was sent back once")) return lead(req);
        return report({ outcome: "delegate", summary: "x", subtasks: [{ agent: "seo", title: "Verkeer", goal: "Klikken deze maand?", doneWhen: [], requiredEvidence: ["klikken 28 dagen"], claims: [] }] as never });
      }
      return report({ outcome: "partially", summary: "Niet nagekeken.", evidence: [] });
    };
    const cited = [ev("SEO zegt: prima", "agent")];

    it("sends a 'succeeded' over a weak subtask back once and settles on 'partially' when the lead insists", async () => {
      const s = setup(lazy(() => done("Verkeer is prima.", cited)));
      const task = await s.orch.submit({ text: "Is het verkeer gedaald?", attachments: [] }, "user");
      await s.scheduler.idle();
      expect(s.orch.subtasks(task.id)[0]?.result?.outcome).toBe("partially");
      const final = s.orch.getTask(task.id)!;
      expect(final.result?.outcome).toBe("partially");
      expect(final.result?.summary).toContain('Subtaak "Verkeer" kwam terug als partially');
      const verify = s.orch.steps(task.id).filter((x) => x.step === "verify");
      expect(verify[0]?.output).toMatchObject({ pass: false });
      expect(s.orch.steps(task.id).map((x) => x.step)).toContain("rework");
    });

    it("accepts the lead's honest correction after the rework", async () => {
      const s = setup(lazy((req) => (ctx(req).includes("was sent back once") ? report({ outcome: "partially", summary: "Niet bevestigd: geen cijfers.", evidence: [] }) : done("Verkeer is prima.", cited))));
      const task = await s.orch.submit({ text: "Is het verkeer gedaald?", attachments: [] }, "user");
      await s.scheduler.idle();
      expect(s.orch.getTask(task.id)?.result).toMatchObject({ outcome: "partially", summary: "Niet bevestigd: geen cijfers." });
    });

    it("lets the lead claim success when it backs the result with its own data", async () => {
      const s = setup(lazy(() => done("Zelf nagekeken: geen daling.", [ev("Klikken 28 dagen", "tool", { value: "4.210 (was 4.390)" })])));
      const task = await s.orch.submit({ text: "Is het verkeer gedaald?", attachments: [] }, "user");
      await s.scheduler.idle();
      expect(s.orch.getTask(task.id)?.result?.outcome).toBe("succeeded");
    });
  });

  it("refuses delegation to agents outside mayContact and lets the chief do it itself", async () => {
    const s = setup((req) => {
      if (req.agent.slug !== "chief-of-staff") return done();
      if (ctx(req).includes("Your delegation was refused")) return done("Zelf gedaan.");
      return report({ outcome: "delegate", summary: "x", subtasks: [{ agent: "content", title: "t", goal: "g", context: "", doneWhen: [], requiredEvidence: [], claims: [] }] });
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
      return report({ outcome: "delegate", summary: "x", subtasks: [{ agent: "content", title: "t", goal: "g", context: "", doneWhen: [], requiredEvidence: [], claims: [] }] });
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
      return report({
        outcome: "delegate",
        summary: "x",
        subtasks: [
          { agent: "seo", title: "A", goal: "a", context: "", doneWhen: [], requiredEvidence: [], claims: ["site:a/page:/"] },
          { agent: "content", title: "B", goal: "b", context: "", doneWhen: [], requiredEvidence: [], claims: ["site:a/page:/"] },
        ],
      });
    });
    const task = await s.orch.submit({ text: "Verbeter de homepage", attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.subtasks(task.id)).toHaveLength(0);
    expect(ctx(s.runtime.calls[1]!)).toContain("both change site:a/page:/");
  });

  it("splits the remaining task budget over the subtasks and counts their spend toward the parent", async () => {
    const s = setup(chiefDelegates([
      { agent: "seo", title: "A", goal: "a" },
      { agent: "content", title: "B", goal: "b" },
    ]));
    const task = await s.orch.submit({ text: "Groot werk", budget: { usdPerTask: 0.0025 }, attachments: [] }, "user");
    await s.scheduler.idle();
    const subs = s.orch.subtasks(task.id);
    expect(subs).toHaveLength(2);
    for (const sub of subs) expect(sub.budget.usdPerTask).toBeCloseTo(0.0015 / 3, 6);
    // chief 0.001 + two subtasks 0.001 each = 0.003 >= 0.0025: the consolidation turn does not start.
    const parent = s.orch.getTask(task.id)!;
    expect(parent.status).toBe("paused");
    expect(s.runtime.calls.filter((c) => c.agent.isChiefOfStaff)).toHaveLength(1);
    expect(s.notes.some((n) => n.reason === "needs-you" && n.link === `/tasks/${task.id}`)).toBe(true);
  });
});

describe("verify", () => {
  it("sends work back once when required evidence is missing, then accepts", async () => {
    const s = setup((_req, n) => (n === 1 ? report({ outcome: "succeeded", summary: "Klaar", evidence: [] }) : done("Klaar met bewijs", [ev("Screenshot van de pagina", "tool", { ref: "file:shot.png" })])));
    const task = await s.orch.submit({ text: "Maak een screenshot", toAgentId: s.seo.id, attachments: [] }, "user", { understanding: Understanding.parse({ title: "Screenshot", requiredEvidence: ["screenshot pagina"] }) });
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.result?.outcome).toBe("succeeded");
    expect(s.runtime.calls).toHaveLength(2);
    expect(ctx(s.runtime.calls[1]!)).toContain("was sent back once");
    expect(s.orch.steps(task.id).map((x) => x.step)).toContain("rework");
  });

  it("does not accept the agent's own claim as required evidence", async () => {
    const s = setup(() => done("Klaar", [ev("Screenshot van de pagina gemaakt", "agent")]));
    const task = await s.orch.submit({ text: "Maak een screenshot", toAgentId: s.seo.id, attachments: [] }, "user", { understanding: Understanding.parse({ title: "Screenshot", requiredEvidence: ["screenshot pagina"] }) });
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.result?.outcome).toBe("partially");
    expect(final.result?.summary).toContain("niet onderbouwd met een tool of bron");
  });

  it("reports 'partially' honestly when the rework still misses the contract", async () => {
    const s = setup(() => report({ outcome: "succeeded", summary: "Klaar", evidence: [] }), {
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

  it("falls back to the full code check when the verification model fails", async () => {
    const contract = { title: "Rapport", type: "report", doneWhen: ["Rapport met cijfers"], requiredEvidence: ["conversies uit analytics", "klikken uit search console"] };
    const s = setup(() => done("Klaar", [ev("Klikken uit Search Console", "tool", { value: "4.210" }), ev("Paginatitel gecontroleerd", "tool")]), {
      models: (req) => (req.system?.includes("task contract") ? contract : new Error("model offline")),
    });
    const task = await s.orch.submit({ text: "Maak een rapport", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.result?.outcome).toBe("partially");
    expect(final.result?.summary).toContain("conversies uit analytics");
    expect(final.result?.summary).not.toContain("klikken uit search console");
    expect(s.seen.some((e) => e.type === "system" && JSON.stringify(e.data).includes("Het controlemodel is mislukt"))).toBe(true);
  });

  it("does not report a run without a report as succeeded", async () => {
    const s = setup(() => ({ text: "Ik heb het gedaan, denk ik." }));
    const task = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.status).toBe("done");
    expect(final.result?.outcome).toBe("partially");
    expect(s.runtime.calls).toHaveLength(2);
    expect(ctx(s.runtime.calls[1]!)).toContain("was sent back once");
  });
});

describe("verify: the task's own records (run 2)", () => {
  it("gives verification the task's changes and the person's approvals, so an approved change and its later measurement count", async () => {
    const changes: ChangeRecord[] = [];
    const sent: Record<string, unknown>[] = [];
    const s = setup(
      (req, _n, run) => {
        const at = new Date().toISOString();
        changes.push(ChangeRecord.parse({
          id: "chg_kosten", agentId: run.agentId, taskId: req.task!.id, resource: "site:warmtewijzer.example/page:/warmtepomp-kosten/", kind: "page-meta",
          problem: "CTR 1,2% bij positie 3,7", evidence: [], expectedEffect: "CTR omhoog", metric: "gsc:ctr page=/warmtepomp-kosten/ 28d", baseline: 1.2,
          measureAfterDays: 28, rollbackPlan: "Oude titel terugzetten", status: "measuring", necessity: "questionable", appliedAt: at, measureAt: "2027-01-06T05:45:37.090Z", createdAt: at,
        }));
        const approval = { id: "apr_kosten", agentId: run.agentId, runId: run.id, taskId: req.task!.id, kind: "tool-call" as const, title: "SEO wil de titel van /warmtepomp-kosten/ wijzigen", explanation: "", payload: { changeProposalId: "chg_kosten" }, status: "approved" as const, decidedVia: "dashboard" as const, createdAt: at, decidedAt: at };
        s.events.publish({ type: "approval.resolved", agentId: run.agentId, runId: run.id, taskId: req.task!.id, data: approval });
        return done("Titel en description staan live.", [ev("Nieuwe titel live", "tool", { value: "200 OK" })]);
      },
      {
        changes,
        models: (req) => {
          if (req.system?.includes("task contract")) return { title: "Zoekweergave /warmtepomp-kosten/", type: "general", doneWhen: ["change_propose ingediend met meetmoment en terugdraaiplan", "titel aangepast"], requiredEvidence: [], resources: [] };
          const input = JSON.parse((req.messages[0]!.parts[0] as { text: string }).text) as { changes?: { status: string; measureAt?: string; rollbackPlan?: string; critic?: string }[]; approvals?: { decision: string; changeId?: string }[] };
          sent.push(input);
          const change = input.changes?.find((c) => c.status === "measuring" && c.measureAt && c.rollbackPlan);
          const approved = input.approvals?.some((a) => a.decision === "approved" && a.changeId === "chg_kosten");
          return change && approved ? { verdict: "pass", missing: [], reason: "ok" } : { verdict: "fail", missing: ["Terugdraaiplan ontbreekt", "criticus twijfelde, niet onderbouwd"], reason: "niet aangetoond" };
        },
      },
    );
    const task = await s.orch.submit({ text: "Verbeter de zoekweergave van /warmtepomp-kosten/", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(sent[0]).toMatchObject({
      changes: [{ id: "chg_kosten", status: "measuring", critic: "questionable", measureAt: "2027-01-06T05:45:37.090Z", rollbackPlan: "Oude titel terugzetten" }],
      approvals: [{ decision: "approved", via: "dashboard", changeId: "chg_kosten" }],
    });
    const final = s.orch.getTask(task.id)!;
    expect(final.result?.outcome).toBe("succeeded");
    expect(s.runtime.calls).toHaveLength(1);
  });

  it("sends no records when the task has none, so verification input stays as it was", async () => {
    const sent: Record<string, unknown>[] = [];
    const s = setup(() => done(), {
      changes: [],
      models: (req) => {
        if (req.system?.includes("task contract")) return { title: "Check", type: "general", doneWhen: ["pagina gecontroleerd"], requiredEvidence: [], resources: [] };
        sent.push(JSON.parse((req.messages[0]!.parts[0] as { text: string }).text));
        return { verdict: "pass", missing: [], reason: "ok" };
      },
    });
    await s.orch.submit({ text: "Controleer de pagina", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(Object.keys(sent[0]!).sort()).toEqual(["doneWhen", "goal", "requiredEvidence", "result", "title"]);
  });
});

describe("stuck ladder", () => {
  it("retries, tries another approach, asks a colleague, then asks the user, and continues on the answer", async () => {
    let consulted = false;
    const s = setup((req) => {
      if (req.task?.type === "consult") {
        consulted = true;
        return report({ outcome: "succeeded", summary: "Gebruik de sitemap." });
      }
      if (ctx(req).includes("Answer: Gebruik staging")) return done("Gelukt via staging.");
      if (ctx(req).includes("Gebruik de sitemap.")) return report({ outcome: "stuck", summary: "Geen toegang tot de server", question: { text: "Mag ik staging gebruiken?", options: [] } });
      return new Error("tool timeout");
    });
    const task = await s.orch.submit({ text: "Crawl de site", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    let cur = s.orch.getTask(task.id)!;
    expect(consulted).toBe(true);
    expect(cur.status).toBe("waiting-user");
    expect(s.orch.state(task.id).question?.text).toBe("Mag ik staging gebruiken?");
    expect(s.notes.some((n) => n.reason === "needs-you" && n.body === "Mag ik staging gebruiken?")).toBe(true);
    const ladder = s.orch.steps(task.id).map((x) => x.step).filter((x) => x.startsWith("ladder:"));
    expect(ladder).toEqual(["ladder:retry", "ladder:other-approach", "ladder:ask-colleague", "ladder:ask-user"]);
    expect(ctx(s.runtime.calls[1]!)).toContain("tool timeout");
    expect(ctx(s.runtime.calls[2]!)).toContain("clearly different way");
    const consult = s.orch.subtasks(task.id).find((x) => x.type === "consult")!;
    expect(consult.ownerAgentId).toBe(s.chief.id);
    expect(consult.goal).toMatch(/ zit vast op een taak en vraagt jouw advies\./);
    expect(consult.goal).toContain("Taak: Crawl de site");

    await s.orch.answer(task.id, "Gebruik staging");
    await s.scheduler.idle();
    cur = s.orch.getTask(task.id)!;
    expect(cur.status).toBe("done");
    expect(cur.result?.summary).toBe("Gelukt via staging.");
  });

  it("fails honestly when the agent may not contact the user", async () => {
    const s = setup((req) => (req.task?.type === "consult" ? report({ outcome: "succeeded", summary: "Geen idee" }) : new Error("kapot")));
    s.registry.upsert({ ...s.seo, access: { ...s.seo.access, mayContact: { agents: [], user: false, external: false } } });
    const task = await s.orch.submit({ text: "Doe iets", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.status).toBe("failed");
    expect(final.result?.outcome).toBe("failed");
    expect(s.orch.subtasks(task.id)).toHaveLength(0);
  });

  it("does not leave the chief idle after its own failed turn (OMB #6422)", async () => {
    const s = setup((_req, n) => (n === 1 ? new Error("provider 529") : done("Toch gelukt.")));
    const task = await s.orch.submit({ text: "Plan de week", attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("done");
    expect(s.runtime.calls.every((c) => c.agent.isChiefOfStaff)).toBe(true);
  });

  it("asks the person at once when a tool was refused for good, and ends the task when the same refusal comes back", async () => {
    const s = setup((_req, _n, run) => {
      callTool(s.events, run, "site_read");
      refuseTool(s.events, run, "web-fetch");
      return report({ outcome: "stuck", summary: "Geen internet: web-fetch is geweigerd", findings: ["De pagina noemt geen bedragen"] });
    });
    const task = await s.orch.submit({ text: "Zoek de ISDE-bedragen op", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("waiting-user");
    expect(s.runtime.calls).toHaveLength(1);
    expect(s.orch.subtasks(task.id)).toHaveLength(0);
    const ladder = () => s.orch.steps(task.id).map((x) => x.step).filter((x) => x.startsWith("ladder:"));
    expect(ladder()).toEqual(["ladder:ask-user"]);
    expect(s.orch.state(task.id).question?.text).toContain("web-fetch (beleid van de agent)");

    await s.orch.answer(task.id, "Doe maar wat je kunt");
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(s.runtime.calls).toHaveLength(2);
    expect(final.status).toBe("failed");
    expect(final.result?.summary).toContain("Geblokkeerd na 2 beurten");
    expect(final.result?.summary).toContain("Geen internet: web-fetch is geweigerd");
    expect(final.result?.summary).toContain("web-fetch (beleid van de agent)");
    expect(ladder()).toEqual(["ladder:ask-user"]);

    const second = ctx(s.runtime.calls[1]!);
    expect(second).toContain("Earlier turns on this task");
    expect(second).toContain("- Turn 1 (stuck): Geen internet: web-fetch is geweigerd");
    expect(second).toContain("Found: De pagina noemt geen bedragen");
    expect(second).toContain("Tools called: site_read, web-fetch");
    expect(second).toContain("Refused in this task");
    expect(second).toContain("- web-fetch: policy forbids this action (read)");
  });

  it("treats a tool call the person denied as a lasting refusal too", async () => {
    const s = setup((_req, n, run) => {
      if (n > 1) return done();
      const denied = { ...approval({ id: newId("apr"), agentId: run.agentId, runId: run.id, ...(run.taskId ? { taskId: run.taskId } : {}), status: "denied" }), payload: { toolId: "wp_publish" } };
      s.events.publish({ type: "approval.resolved", agentId: run.agentId, runId: run.id, ...(run.taskId ? { taskId: run.taskId } : {}), data: denied });
      return report({ outcome: "stuck", summary: "Publiceren is geweigerd" });
    });
    const task = await s.orch.submit({ text: "Publiceer de pagina", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("waiting-user");
    expect(s.orch.state(task.id).question?.text).toContain("wp_publish (door jou geweigerd)");
    expect(s.orch.state(task.id).refused).toEqual([{ toolId: "wp_publish", by: "person", error: "the person denied this call" }]);
  });

  it("does not start the ladder over after the person's answer and stops at the stuck cap", async () => {
    const s = setup((req) => (req.task?.type === "consult" ? report({ outcome: "succeeded", summary: "Geen idee" }) : new Error("server onbereikbaar")));
    const task = await s.orch.submit({ text: "Crawl de site", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("waiting-user");
    await s.orch.answer(task.id, "Probeer het nog eens");
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.status).toBe("failed");
    expect(final.result?.summary).toContain("Geblokkeerd");
    expect(final.result?.summary).toContain("server onbereikbaar");
    const ladder = s.orch.steps(task.id).map((x) => x.step).filter((x) => x.startsWith("ladder:"));
    expect(ladder).toEqual(["ladder:retry", "ladder:other-approach", "ladder:ask-colleague", "ladder:ask-user"]);
    expect(s.runtime.calls.filter((c) => c.task?.type !== "consult")).toHaveLength(5);
  });

  it("re-runs a turn the engine marked interrupted without climbing the ladder", async () => {
    const s = setup((_req, n) => (n === 1 ? { status: "failed", error: "restart", report: { outcome: "stuck", summary: "", by: "engine", reason: "interrupted" } } : done()));
    const task = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("done");
    expect(s.orch.steps(task.id).some((x) => x.step.startsWith("ladder:"))).toBe(false);
  });
});

describe("asking the user", () => {
  it("posts the question in the task's thread and takes a chat message there as the answer", async () => {
    const s = setup((req, n) => (n === 1 ? report({ outcome: "ask-user", summary: "Vraag", question: { text: "Welke site?", options: ["A", "B"] } }) : done(`Gedaan: ${ctx(req).includes("Answer: Site A") ? "A" : "?"}`)));
    const thread = s.threads.create(s.seo.id, "Sites");
    const task = await s.orch.submit({ text: "Pas de site aan", toAgentId: s.seo.id, threadId: thread.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("waiting-user");
    const asked = s.threads.messages(thread.id).at(-1)!;
    expect(asked.text).toContain("Welke site?");
    expect(asked.cards[0]).toMatchObject({ type: "task-question", data: { taskId: task.id, options: ["A", "B"] } });

    const { run, threadId } = await s.orch.chat({ text: "Site A", threadId: thread.id });
    expect(threadId).toBe(thread.id);
    expect(run.taskId).toBe(task.id);
    await s.scheduler.idle();
    const final = s.orch.getTask(task.id)!;
    expect(final.result?.summary).toBe("Gedaan: A");
    expect(s.runtime.calls).toHaveLength(2);
    const texts = s.threads.messages(thread.id).map((m) => [m.role, m.text]);
    expect(texts.slice(-2)).toEqual([["user", "Site A"], ["agent", "Gedaan: A"]]);
  });

  it("gives the user's answer a turn even when the question came on the last turn", async () => {
    const s = setup((_req, n) => (n === 1 ? report({ outcome: "ask-user", summary: "Vraag", question: { text: "Welke site?", options: [] } }) : done("Gedaan voor site A.")), { limits: { maxTurns: 1 } });
    const task = await s.orch.submit({ text: "Pas de site aan", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("waiting-user");
    await s.orch.answer(task.id, "Site A");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.result?.summary).toBe("Gedaan voor site A.");
    expect(s.runtime.calls).toHaveLength(2);
    await expect(s.orch.answer(task.id, "Nog iets")).rejects.toMatchObject({ status: 409 });
  });

  it("releases claims while waiting and keeps the question through a pause", async () => {
    const s = setup((req, n) => (n === 1 ? report({ outcome: "ask-user", summary: "Vraag", question: { text: "Welke kleur?", options: [] } }) : done(`kleur ${ctx(req).includes("Answer: blauw") ? "blauw" : "?"}`)));
    const claims = () => s.db.all<{ resource: string; task_id: string }>("SELECT resource, task_id FROM orch_claims");
    const task = await s.orch.submit({ text: "Pas de knop aan", toAgentId: s.seo.id, attachments: [] }, "user", { understanding: Understanding.parse({ title: "Knop", resources: ["site:a/page:/"] }) });
    expect(claims()).toEqual([]);
    await tick(5);
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("waiting-user");
    expect(claims()).toEqual([]);
    expect(s.orch.steps(task.id).some((x) => x.step === "research")).toBe(true);

    await s.orch.pause(task.id);
    expect(s.orch.getTask(task.id)?.status).toBe("paused");
    await s.orch.resume(task.id);
    expect(s.orch.getTask(task.id)?.status).toBe("waiting-user");
    expect(s.orch.state(task.id).question?.text).toBe("Welke kleur?");
    await s.scheduler.idle();
    expect(s.runtime.calls).toHaveLength(1);

    await s.orch.answer(task.id, "blauw");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.result?.summary).toBe("kleur blauw");
  });

  it("hands a waiting task's resource to another task and blocks the first on the answer until it is free", async () => {
    let releaseOther!: () => void;
    const otherGate = new Promise<void>((r) => (releaseOther = r));
    const s = setup(async (req) => {
      if (req.agent.id === s.content.id) {
        await otherGate;
        return done("Ander klaar");
      }
      return s.runtime.calls.filter((c) => c.agent.id === s.seo.id).length === 1
        ? report({ outcome: "ask-user", summary: "Vraag", question: { text: "Welke kleur?", options: [] } })
        : done("Knop klaar");
    });
    const first = await s.orch.submit({ text: "Knop", toAgentId: s.seo.id, attachments: [] }, "user", { understanding: Understanding.parse({ title: "Knop", resources: ["site:a/page:/"] }) });
    await s.scheduler.idle();
    expect(s.orch.getTask(first.id)?.status).toBe("waiting-user");
    const second = await s.orch.submit({ text: "Tekst", toAgentId: s.content.id, attachments: [] }, "user", { understanding: Understanding.parse({ title: "Tekst", resources: ["site:a/page:/"] }) });
    await tick(20);
    expect(s.orch.getTask(second.id)?.status).toBe("running");

    await s.orch.answer(first.id, "rood");
    await tick(20);
    expect(s.orch.getTask(first.id)?.status).toBe("blocked");
    releaseOther();
    await s.scheduler.idle();
    expect(s.orch.getTask(second.id)?.status).toBe("done");
    expect(s.orch.getTask(first.id)?.result?.summary).toBe("Knop klaar");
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
    });
    const u = (title: string) => ({ understanding: Understanding.parse({ title, resources: ["site:a/page:/"] }) });
    const first = await s.orch.submit({ text: "Eerste", toAgentId: s.seo.id, attachments: [] }, "user", u("Eerste"));
    await tick(20);
    const second = await s.orch.submit({ text: "Tweede", toAgentId: s.content.id, attachments: [] }, "user", u("Tweede"));
    await tick(20);
    expect(s.orch.getTask(second.id)?.status).toBe("blocked");
    expect(s.orch.claim(second.id, ["site:b/x"]).ok).toBe(true);
    expect(s.orch.claim(second.id, ["site:a/page:/"])).toMatchObject({ ok: false, heldByTaskId: first.id });
    releaseFirst();
    await s.scheduler.idle();
    expect(s.orch.getTask(first.id)?.status).toBe("done");
    expect(s.orch.getTask(second.id)?.status).toBe("done");
    expect(order).toEqual(["Eerste", "Tweede"]);
    expect([...s.scheduler.pendingSignals().keys()].filter((k) => !k.startsWith("task:"))).toEqual([]);
  });
});

describe("control and recovery", () => {
  it("re-enqueues unfinished tasks on startup and finishes them", async () => {
    const home = tempHome();
    const shared = newDb();
    const first = setup(never, { db: shared, home });
    const task = await first.orch.submit({ text: "Lang werk", toAgentId: first.seo.id, attachments: [] }, "user");
    await tick(20);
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
    const chief: Script = (req) =>
      ctx(req).includes("The colleagues you delegated to have finished")
        ? done("Samengevoegd.")
        : report({ outcome: "delegate", summary: "x", subtasks: [{ agent: "seo", title: "Deel", goal: "doe deel", context: "", doneWhen: [], requiredEvidence: [], claims: [] }] });
    const first = setup((req, n, run) => (req.agent.slug === "chief-of-staff" ? chief(req, n, run) : never()), { db: shared, home });
    const task = await first.orch.submit({ text: "Groot werk", attachments: [] }, "user");
    await tick(30);
    expect(first.orch.subtasks(task.id)).toHaveLength(1);
    await first.scheduler.stop();

    const second = setup((req, n, run) => (req.agent.slug === "seo" ? done("Deel klaar.") : chief(req, n, run)), { db: shared, home });
    second.orch.start({ watchdogMs: 0 });
    await second.scheduler.idle();
    expect(second.orch.subtasks(task.id)).toHaveLength(1);
    expect(second.orch.getTask(task.id)?.status).toBe("done");
    expect(second.orch.getTask(task.id)?.result?.summary).toBe("Samengevoegd.");
    second.orch.stop();
  });

  it("sweep() wakes a parent whose wake-up signal was lost", async () => {
    const s = setup((req) =>
      req.agent.slug === "chief-of-staff"
        ? ctx(req).includes("have finished")
          ? done("ok")
          : report({ outcome: "delegate", summary: "x", subtasks: [{ agent: "seo", title: "Deel", goal: "g", context: "", doneWhen: [], requiredEvidence: [], claims: [] }] })
        : done(),
    );
    const original = s.scheduler.signal.bind(s.scheduler);
    let drop = true;
    s.scheduler.signal = (on) => (drop && on.startsWith("task:") ? ((drop = false), 1) : original(on));
    const task = await s.orch.submit({ text: "Werk", attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("running");
    expect(s.orch.sweep()).toBe(1);
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("done");
  });

  it("sweep() re-enqueues a stalled turn but not a job still waiting in the scheduler's queue", async () => {
    const s = setup(never);
    const stalled = await s.orch.submit({ text: "A", toAgentId: s.seo.id, attachments: [] }, "user");
    await tick(20);
    await s.scheduler.stop();
    const queued = await s.orch.submit({ text: "B", toAgentId: s.content.id, attachments: [] }, "user");
    expect(s.orch.getTask(queued.id)?.status).toBe("queued");
    const queuedGen = s.orch.state(queued.id).gen;
    s.clock.advance(HOUR);
    expect(s.orch.sweep()).toBe(1);
    expect(s.orch.state(queued.id).gen).toBe(queuedGen);
    expect(s.orch.state(stalled.id).gen).toBe(2);
  });

  it("sweep() replaces a lost job and fails the task after too many restarts", async () => {
    const s = setup(() => done(), { limits: { maxRestarts: 1 } });
    const task = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    s.scheduler.cancel(s.orch.state(task.id).jobId!);
    expect(s.orch.sweep()).toBe(1);
    s.scheduler.cancel(s.orch.state(task.id).jobId!);
    expect(s.orch.sweep()).toBe(0);
    expect(s.orch.getTask(task.id)?.status).toBe("failed");
    await s.scheduler.idle();
  });

  it("cancels a task with its subtasks, cancels their jobs and frees their resources", async () => {
    const s = setup((req) =>
      req.agent.slug === "chief-of-staff"
        ? report({ outcome: "delegate", summary: "x", subtasks: [{ agent: "seo", title: "Deel", goal: "g", context: "", doneWhen: [], requiredEvidence: [], claims: ["site:z/"] }] })
        : never(),
    );
    const task = await s.orch.submit({ text: "Werk", attachments: [] }, "user");
    await tick(30);
    const [sub] = s.orch.subtasks(task.id);
    const jobs = [s.orch.state(task.id).jobId!, s.orch.state(sub!.id).jobId!];
    await s.orch.cancel(task.id);
    expect(s.orch.getTask(task.id)?.status).toBe("cancelled");
    expect(s.orch.getTask(sub!.id)?.status).toBe("cancelled");
    expect(jobs.map((id) => s.scheduler.getJob(id)?.status)).toEqual(["cancelled", "cancelled"]);
    expect(s.runtime.stopped).toHaveLength(1);
    expect(s.scheduler.signals).toContain(waitKey.task(sub!.id));
    const other = await s.orch.submit({ text: "Ander werk", toAgentId: s.content.id, attachments: [] }, "user");
    expect(s.orch.claim(other.id, ["site:z/"]).ok).toBe(true);
    await s.orch.cancel(other.id);
  });

  it("pause stops the run and cancels the job; resume queues it again", async () => {
    const s = setup((_req, n) => (n === 1 ? never() : done("Na hervatten.")));
    const task = await s.orch.submit({ text: "Pauzeerbaar", toAgentId: s.seo.id, attachments: [] }, "user");
    await tick(20);
    const jobId = s.orch.state(task.id).jobId!;
    await s.orch.pause(task.id);
    expect(s.orch.getTask(task.id)?.status).toBe("paused");
    expect(s.scheduler.getJob(jobId)?.status).toBe("cancelled");
    expect(s.runtime.stopped).toEqual([s.orch.state(task.id).currentRunId]);
    s.orch.recover();
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("paused");
    await s.orch.resume(task.id);
    expect(s.orch.getTask(task.id)?.status).toBe("queued");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.result?.summary).toBe("Na hervatten.");
  });

  it("resume() does not start a second turn while one is in progress", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = setup(async () => {
      await gate;
      return done();
    });
    const task = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    await tick(20);
    expect(s.orch.getTask(task.id)?.status).toBe("running");
    await s.orch.resume(task.id);
    release();
    await s.scheduler.idle();
    expect(s.runtime.calls).toHaveLength(1);
    expect(s.orch.getTask(task.id)?.status).toBe("done");
  });

  it("does not create subtasks under a parent that is no longer active", async () => {
    const s = setup(never);
    const parent = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.orch.cancel(parent.id);
    await expect(s.orch.submit({ text: "Deel", toAgentId: s.content.id, parentTaskId: parent.id, attachments: [] }, s.seo.id)).rejects.toMatchObject({ status: 409 });
    expect(s.orch.subtasks(parent.id)).toHaveLength(0);
  });
});

describe("approvals, budget and pauses", () => {
  it("shows waiting-approval while a run waits for the person, from approval events", async () => {
    let approve!: () => void;
    const decided = new Promise<void>((r) => (approve = r));
    const s = setup(async (req, _n, run) => {
      s.events.publish({ type: "approval.requested", agentId: req.agent.id, taskId: req.task!.id, runId: run.id, data: approval({ id: "apr_1", agentId: req.agent.id, taskId: req.task!.id, runId: run.id }) });
      await decided;
      return done("Gepubliceerd na akkoord.");
    });
    const task = await s.orch.submit({ text: "Publiceer", toAgentId: s.seo.id, attachments: [] }, "user");
    await tick(20);
    expect(s.orch.getTask(task.id)?.status).toBe("waiting-approval");
    expect(s.registry.status(s.seo.id)).toMatchObject({ state: "waiting-approval", currentTaskId: task.id });
    s.events.publish({ type: "approval.resolved", agentId: s.seo.id, taskId: task.id, data: approval({ id: "apr_1", agentId: s.seo.id, taskId: task.id, status: "approved" }) });
    expect(s.orch.getTask(task.id)?.status).toBe("running");
    approve();
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.result?.summary).toBe("Gepubliceerd na akkoord.");
    expect(s.notes.every((n) => !n.title.toLowerCase().includes("approv"))).toBe(true);
  });

  it("pauses instead of continuing when the agent's budget is reached", async () => {
    const s = setup(() => done(), { budget: { allow: () => false, spent: () => 3 } });
    const task = await s.orch.submit({ text: "Duur werk", attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("paused");
    expect(s.runtime.calls).toHaveLength(0);
    expect(s.notes[0]?.reason).toBe("needs-you");
    expect(s.registry.status(s.chief.id)).toMatchObject({ state: "over-budget", spentTodayUsd: 3 });
  });

  it("enforces Budget.usdPerTask from the task's usage before each turn", async () => {
    const s = setup(() => report({ outcome: "stuck", summary: "Nog niet" }));
    const task = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, budget: { usdPerTask: 0.0015 }, attachments: [] }, "user");
    await s.scheduler.idle();
    const t = s.orch.getTask(task.id)!;
    expect(t.status).toBe("paused");
    expect(s.runtime.calls).toHaveLength(2);
    expect(t.usage.costUsd).toBeCloseTo(0.002, 6);
    expect(s.notes.at(-1)).toMatchObject({ reason: "needs-you", priority: "high" });
  });

  it("pauses a task until retryAt when the engine pauses the run, then continues by itself", async () => {
    const clock = createClock();
    const retryAt = new Date(clock().getTime() + HOUR).toISOString();
    const s = setup((_req, n) => (n === 1 ? report({ outcome: "paused", summary: "Gebruikslimiet bereikt", by: "engine", reason: "usage-limit", retryAt }) : done("Later gedaan.")), { clock });
    const task = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("paused");
    expect(s.orch.state(task.id).resumeAt).toBe(retryAt);
    expect(s.scheduler.parked()[0]?.waitFor).toBe(waitKey.timer(retryAt));
    expect(s.notes.at(-1)).toMatchObject({ reason: "summary", priority: "low" });
    s.orch.recover();
    await s.scheduler.idle();
    expect(s.runtime.calls).toHaveLength(1);

    clock.advance(2 * HOUR);
    s.scheduler.runDue();
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.result?.summary).toBe("Later gedaan.");
    expect(s.runtime.calls).toHaveLength(2);
  });

  it("a person's pause overrides a timed system pause", async () => {
    const clock = createClock();
    const retryAt = new Date(clock().getTime() + HOUR).toISOString();
    const s = setup(() => report({ outcome: "paused", summary: "Limiet", by: "engine", reason: "usage-limit", retryAt }), { clock });
    const task = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    await s.orch.pause(task.id);
    expect(s.orch.state(task.id).resumeAt).toBeUndefined();
    clock.advance(2 * HOUR);
    s.scheduler.runDue();
    await s.scheduler.idle();
    expect(s.runtime.calls).toHaveLength(1);
    expect(s.orch.getTask(task.id)?.status).toBe("paused");
  });

  it("pauses without a needs-you alert when the person stopped the run", async () => {
    const s = setup(never);
    const task = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    await tick(20);
    await s.runtime.stop(s.orch.state(task.id).currentRunId!);
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("paused");
    expect(s.notes).toHaveLength(0);
  });
});

describe("agent status", () => {
  it("is computed from runs, tasks and spend, and published as agent.status on change", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = setup(async () => (await gate, done()), { budget: { allow: () => true, spent: (q) => (q.agentId ? 1.25 : 9) } });
    const task = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    await tick(20);
    expect(s.registry.status(s.seo.id)).toMatchObject({ state: "working", currentTaskId: task.id, spentTodayUsd: 1.25 });
    release();
    await s.scheduler.idle();
    expect(s.registry.status(s.seo.id).state).toBe("idle");
    const published = s.seen.filter((e) => e.type === "agent.status" && e.agentId === s.seo.id).map((e) => JSON.stringify(e.data));
    expect(published.some((x) => x.includes('"state":"working"'))).toBe(true);
    expect(published.at(-1)).toContain('"state":"idle"');
    expect(published.every((x, i) => i === 0 || x !== published[i - 1])).toBe(true);
  });
});

describe("follow-ups", () => {
  it("schedules a timed follow-up as a check task for the same agent", async () => {
    const clock = createClock();
    const at = new Date(clock().getTime() + 14 * 24 * HOUR).toISOString();
    const s = setup(
      (req) =>
        ctx(req).includes("Geplande controle") || req.input.includes("Geplande controle")
          ? report({ outcome: "nothing-needed", summary: "Posities gestegen.", evidence: [ev("Positie 2", "api")] })
          : report({ outcome: "succeeded", summary: "Titels aangepast.", evidence: [ev("Titels live", "tool")], followUps: [{ title: "Meet de posities opnieuw", at }, { title: "Zonder tijd" }] }),
      { clock },
    );
    const task = await s.orch.submit({ text: "Verbeter de titels", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("done");
    const follow = s.orch.listTasks({ agentId: s.seo.id }).filter((x) => x.id !== task.id);
    expect(follow).toHaveLength(1);
    expect(follow[0]).toMatchObject({ title: "Meet de posities opnieuw", status: "queued", createdBy: s.seo.id });
    expect(follow[0]?.goal).toContain(task.id);
    expect(follow[0]?.goal).toMatch(/^Geplande controle: Meet de posities opnieuw\n/);
    expect(s.runtime.calls).toHaveLength(1);

    clock.advance(15 * 24 * HOUR);
    s.scheduler.runDue();
    await s.scheduler.idle();
    expect(s.orch.getTask(follow[0]!.id)?.result?.outcome).toBe("nothing-needed");
    expect(s.orch.listTasks({ agentId: s.seo.id })).toHaveLength(2);
  });

  it("leaves the measurement of a change to the ledger: no check task on its date; a kept follow-up shows its planned date (run 2)", async () => {
    const clock = createClock();
    const day = 24 * HOUR;
    const measureAt = new Date(clock().getTime() + 28 * day).toISOString();
    const changes: ChangeRecord[] = [];
    const s = setup(
      (req, _n, run) => {
        changes.push(ChangeRecord.parse({
          id: "chg_kosten", agentId: run.agentId, taskId: req.task!.id, resource: "site:warmtewijzer.example/page:/warmtepomp-kosten/", kind: "page-meta", problem: "CTR 1,2%",
          expectedEffect: "CTR omhoog", metric: "gsc:ctr page=/warmtepomp-kosten/ 28d", measureAfterDays: 28, rollbackPlan: "Oude titel terug", status: "measuring",
          appliedAt: clock().toISOString(), measureAt, createdAt: clock().toISOString(),
        }));
        const followUps = [
          // The agent's own plan to measure after 4 weeks: the date as a day, as Haiku wrote it in run 2.
          { title: "Meting na 4 weken: CTR en klikken van /warmtepomp-kosten/", at: measureAt.slice(0, 10) + "T00:00:00.000Z" },
          { title: "Controleer of Google de nieuwe titel toont", at: new Date(clock().getTime() + 7 * day).toISOString() },
        ];
        return report({ outcome: "succeeded", summary: "Titel staat live.", evidence: [ev("Titel live", "tool")], followUps });
      },
      { clock, changes },
    );
    const task = await s.orch.submit({ text: "Verbeter de titel van /warmtepomp-kosten/", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    const follow = s.orch.listTasks({ agentId: s.seo.id }).filter((x) => x.id !== task.id);
    expect(follow.map((x) => x.title)).toEqual(["Controleer of Google de nieuwe titel toont"]);
    expect(follow[0]).toMatchObject({ status: "queued", startAt: new Date(clock().getTime() + 7 * day).toISOString() });
    expect(s.orch.steps(task.id).find((x) => x.step === "follow-up" && (x.output as { skipped?: string }).skipped)?.output).toMatchObject({ skipped: "measured-by-ledger", changeId: "chg_kosten", measureAt });
  });

  it("does not schedule follow-ups for routine tasks", async () => {
    const at = "2027-01-01T00:00:00.000Z";
    const s = setup(() => report({ outcome: "succeeded", summary: "ok", evidence: [ev("x")], followUps: [{ title: "Later", at }] }));
    const task = await s.orch.submit({ text: "Routine", toAgentId: s.seo.id, routineId: "rtn_1", attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.routineId).toBe("rtn_1");
    expect(s.orch.listTasks()).toHaveLength(1);
    expect(s.notes).toHaveLength(0);
  });
});

describe("goal review", () => {
  const goal = (s: ReturnType<typeof setup>) =>
    s.orch.goals.upsert({
      id: "gol_9", title: "Verkeer", ownerAgentId: s.seo.id, status: "active", reviewCron: "0 8 * * 1", milestones: [], description: "",
      kpis: [{ id: "kpi_c", name: "clicks", unit: "", target: 1000, direction: "up", measure: "gsc:clicks" }],
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    });
  const review = async (s: ReturnType<typeof setup>) => {
    const routine = s.scheduler.routines()[0]!;
    expect(routine.trigger).toEqual({ kind: "goal-check", goalId: "gol_9" });
    const task = await s.orch.submit({ text: routine.instruction, toAgentId: routine.agentId, type: routine.taskType!, goalId: "gol_9", routineId: routine.id, attachments: [] }, "user");
    await s.scheduler.idle();
    return s.orch.getTask(task.id)!;
  };

  it("closes an on-track goal review without a model call or turn, and runs an agent turn when off track", async () => {
    const s = setup(() => done(), { models: () => ({ verdict: "pass" }) });
    goal(s);
    s.orch.goals.recordReading({ goalId: "gol_9", kpiId: "kpi_c", value: 100, at: "2026-01-01T00:00:00.000Z", source: { kind: "api", at: "2026-01-01T00:00:00.000Z" } });
    s.orch.goals.recordReading({ goalId: "gol_9", kpiId: "kpi_c", value: 150, at: "2026-02-01T00:00:00.000Z", source: { kind: "api", at: "2026-02-01T00:00:00.000Z" } });
    const onTrack = await review(s);
    expect(onTrack.result?.outcome).toBe("nothing-needed");
    expect(onTrack.result?.summary).toContain("Op schema");
    expect(s.runtime.calls).toHaveLength(0);
    expect(s.models?.calls).toHaveLength(0);
    expect(s.notes).toHaveLength(0);

    s.orch.goals.recordReading({ goalId: "gol_9", kpiId: "kpi_c", value: 90, at: "2026-03-01T00:00:00.000Z", source: { kind: "api", at: "2026-03-01T00:00:00.000Z" } });
    const offTrack = await review(s);
    expect(s.runtime.calls).toHaveLength(1);
    expect(ctx(s.runtime.calls[0]!)).toContain("off-track");
    expect(offTrack.status).toBe("done");
    expect(s.orch.listTasks({ goalId: "gol_9" })).toHaveLength(2);
  });

  it("tells the person once when a goal has no measurements after two reviews, then stays quiet", async () => {
    const s = setup(() => done());
    goal(s);
    await review(s);
    expect(s.notes).toHaveLength(0);
    await review(s);
    expect(s.notes).toHaveLength(1);
    expect(s.notes[0]).toMatchObject({ reason: "needs-you", link: "/goals/gol_9" });
    await review(s);
    expect(s.notes).toHaveLength(1);
    expect(s.runtime.calls).toHaveLength(0);
  });

  it("publishes goal.updated and removes the review routine with the goal", () => {
    const s = setup(() => done());
    goal(s);
    expect(s.seen.some((e) => e.type === "goal.updated")).toBe(true);
    s.orch.goals.remove("gol_9");
    expect(s.scheduler.routines()).toHaveLength(0);
  });
});

describe("language", () => {
  it("writes what the person reads in Settings.locale, read when written, whatever the agent's language", async () => {
    let locale: "nl" | "en" = "en";
    const s = setup(() => done("Klaar."), { locale: () => locale });
    expect(s.seo.language).toBe("nl");
    await s.orch.submit({ text: "Controleer de homepage", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.notes.at(-1)?.title).toBe("Done: Controleer de homepage");
    locale = "nl";
    await s.orch.submit({ text: "Controleer de contactpagina", toAgentId: s.seo.id, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.notes.at(-1)?.title).toBe("Klaar: Controleer de contactpagina");
  });
});

describe("chat", () => {
  it("returns at once and appends the agent's reply to the thread when the run ends", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const s = setup(async (_req, n) => {
      if (n === 1) await gate;
      return { text: n === 1 ? "Hallo! Waarmee kan ik helpen?" : "Dat plan ik in." };
    });
    const first = await s.orch.chat({ text: "Hoi" });
    expect(first.run.agentId).toBe(s.chief.id);
    expect(first.run.status).toBe("running");
    expect(s.threads.messages(first.threadId).map((m) => m.role)).toEqual(["user"]);
    release();
    await tick(10);
    const second = await s.orch.chat({ text: "Plan een overleg", threadId: first.threadId });
    await tick(10);
    expect(second.threadId).toBe(first.threadId);
    expect(s.threads.messages(first.threadId).map((m) => [m.role, m.text])).toEqual([
      ["user", "Hoi"], ["agent", "Hallo! Waarmee kan ik helpen?"], ["user", "Plan een overleg"], ["agent", "Dat plan ik in."],
    ]);
    expect(s.threads.messages(first.threadId)[1]?.runId).toBe(first.run.id);
    expect(ctx(s.runtime.calls[1]!)).not.toContain("Hallo! Waarmee");
    expect(s.runtime.calls[1]?.threadId).toBe(first.threadId);
    expect(s.registry.status(s.chief.id).state).toBe("idle");
  });

  it("a question the chief asks in a chat waits for the person (status and chatQuestions) until they answer in that chat", async () => {
    const question = { text: "Wil je de titel van /hybride-warmtepomp/ toch veranderen?", options: ["Nee, laat staan (aanbevolen)", "Ja"] };
    const s = setup((_req, n) => (n === 1 ? report({ outcome: "ask-user", summary: "", question }) : { text: "Dan laat ik de titel staan." }));
    const { threadId, run } = await s.orch.chat({ text: "Maak de titel van /hybride-warmtepomp/ pakkender." });
    await tick(10);
    expect(s.runtime.runs.get(run.id)?.status).toBe("paused");
    expect(s.registry.status(s.chief.id)).toMatchObject({ state: "waiting-user", currentRunId: run.id, detail: question.text });
    expect(chatQuestions(s.runtime, s.chief.id).map((r) => r.id)).toEqual([run.id]);
    expect(s.seen.some((e) => e.type === "agent.status" && e.data.state === "waiting-user")).toBe(true);
    expect(s.threads.messages(threadId).at(-1)).toMatchObject({ role: "agent", runId: run.id, text: question.text });

    await s.orch.chat({ text: "Nee, laat staan.", threadId });
    await tick(10);
    expect(chatQuestions(s.runtime, s.chief.id)).toEqual([]);
    expect(s.registry.status(s.chief.id).state).toBe("idle");
    expect(s.runtime.calls[1]?.threadId).toBe(threadId);
  });

  it("passes thread history only when chatHistory is set, and attachments as a card and context", async () => {
    const s = setup((_req, n) => ({ text: `antwoord ${n}` }), { limits: { chatHistory: 4 } });
    const first = await s.orch.chat({ text: "Hoi" });
    await tick(10);
    await s.orch.chat({ text: "Bekijk dit", threadId: first.threadId, attachments: [{ name: "offerte.pdf", mime: "application/pdf", path: "C:/tmp/offerte.pdf" }] });
    await tick(10);
    expect(ctx(s.runtime.calls[1]!)).toContain("agent: antwoord 1");
    expect(ctx(s.runtime.calls[1]!)).toContain("offerte.pdf (application/pdf): C:/tmp/offerte.pdf");
    expect(s.threads.messages(first.threadId)[2]?.cards[0]?.type).toBe("attachments");
  });

  it("posts a system message when the chat run fails, and rejects unknown threads", async () => {
    const s = setup(() => new Error("model down"));
    const { threadId } = await s.orch.chat({ text: "Hoi" });
    await tick(10);
    expect(s.threads.messages(threadId).at(-1)).toMatchObject({ role: "system" });
    expect(s.threads.messages(threadId).at(-1)?.text).toContain("model down");
    await expect(s.orch.chat({ text: "x", threadId: "thr_none" })).rejects.toMatchObject({ status: 404 });
  });
});

describe("agent tools", () => {
  it("lets the chief create a durable task from a chat that reports back in the same thread", async () => {
    let created: { taskId: string } | undefined;
    const s = setup(async (req, _n, run) => {
      if (!req.task && req.agent.isChiefOfStaff) {
        const tool = s.orch.tools().find((x) => x.descriptor.id === "task_create")!;
        created = (await tool.handler({ text: "Audit van de homepage", toAgent: "seo", doneWhen: ["Audit met cijfers"] }, toolCtx(req.agent, run.id))) as { taskId: string };
        return { text: "Ik heb de SEO-specialist gevraagd een audit te doen." };
      }
      return done("Audit klaar: 3 problemen.");
    });
    const { threadId } = await s.orch.chat({ text: "Kun je de homepage laten checken?" });
    await tick(10);
    await s.scheduler.idle();
    const task = s.orch.getTask(created!.taskId)!;
    expect(task.ownerAgentId).toBe(s.seo.id);
    expect(task.createdBy).toBe(s.chief.id);
    expect(task.threadId).toBe(threadId);
    expect(task.status).toBe("done");
    const texts = s.threads.messages(threadId).map((m) => m.text);
    expect(texts).toContain("Ik heb de SEO-specialist gevraagd een audit te doen.");
    expect(texts.at(-1)).toBe("Audit klaar: 3 problemen.");
  });

  it("turns the chief's brief into conditions the owner can meet: no tool call ids, the later measurement apart (run 2)", async () => {
    const brief = [
      "change_propose ingediend met bewijs (callIds tcl_bc5585ad4eed4aea80aa en tcl_20c2eae9da0c4313b66b), meetmoment en terugdraaiplan",
      "title en meta description van /warmtepomp-kosten/ aangepast en live geverifieerd",
      "Meting na 4 weken: CTR en klikken van /warmtepomp-kosten/ tegenover nulmeting 1,2%, met callId",
    ];
    let created: { taskId: string; doneWhen: string[] } | undefined;
    const verified: string[][] = [];
    const s = setup(
      async (req, _n, run) => {
        if (!req.task && req.agent.isChiefOfStaff) {
          const tool = s.orch.tools().find((x) => x.descriptor.id === "task_create")!;
          created = (await tool.handler({ text: "Verbeter de zoekweergave van /warmtepomp-kosten/ (bron: tcl_bc5585ad4eed4aea80aa).", toAgent: "seo", doneWhen: brief }, toolCtx(req.agent, run.id))) as never;
          return { text: "Taak gemaakt." };
        }
        return done("Titel en description staan live.", [ev("Nieuwe titel live", "tool", { value: "200 OK" })]);
      },
      {
        models: (req) => {
          if (req.system?.includes("task contract")) {
            // A cheap model that copies the brief as it is, the way Haiku did in run 2.
            return {
              title: "Zoekweergave /warmtepomp-kosten/",
              type: "general",
              doneWhen: brief,
              requiredEvidence: ["GSC-export callId tcl_bc5585ad4eed4aea80aa met CTR 1,2%", "Meting na 4 weken: CTR in GSC, met callId"],
              resources: [],
            };
          }
          const sent = JSON.parse((req.messages[0]!.parts[0] as { text: string }).text) as { doneWhen: string[] };
          verified.push(sent.doneWhen);
          const impossible = sent.doneWhen.filter((d) => /tcl_|na 4 weken/.test(d));
          return impossible.length ? { verdict: "fail", missing: impossible, reason: "niet aangetoond" } : { verdict: "pass", missing: [], reason: "ok" };
        },
      },
    );
    await s.orch.chat({ text: "Verbeter wat echt verbetering nodig heeft." });
    await tick(10);
    await s.scheduler.idle();
    const task = s.orch.getTask(created!.taskId)!;
    const classify = s.models!.calls.find((c) => c.system?.includes("task contract"))!;
    expect((classify.messages[0]!.parts[0] as { text: string }).text).toContain("- Meting na 4 weken: CTR en klikken");
    expect(task.doneWhen).toEqual(["change_propose ingediend met bewijs, meetmoment en terugdraaiplan", "title en meta description van /warmtepomp-kosten/ aangepast en live geverifieerd"]);
    expect(task.requiredEvidence).toEqual(["GSC-export met CTR 1,2%"]);
    expect(created!.doneWhen).toEqual(task.doneWhen);
    expect(s.orch.state(task.id).understanding?.later).toEqual(["Meting na 4 weken: CTR en klikken van /warmtepomp-kosten/ tegenover nulmeting 1,2%, met callId", "Meting na 4 weken: CTR in GSC, met callId"]);
    const turn = s.runtime.calls.find((c) => c.task?.id === task.id)!;
    expect(ctx(turn)).toContain("## Measured later, not part of this task");
    expect(ctx(turn)).toContain("- Meting na 4 weken: CTR in GSC, met callId");
    expect(task.status).toBe("done");
    expect(task.result?.outcome).toBe("succeeded");
    expect(s.runtime.calls.filter((c) => c.task?.id === task.id)).toHaveLength(1);
    expect(verified.flat().some((d) => /tcl_|na 4 weken/.test(d))).toBe(false);
  });

  it("without a classifier the chief's conditions are still cleaned, and a person's own conditions stay as given", async () => {
    const s = setup(() => done());
    const tool = s.orch.tools().find((x) => x.descriptor.id === "task_create")!;
    const { threadId } = await s.orch.chat({ text: "Hoi" });
    const run = [...s.runtime.runs.values()].find((r) => r.threadId === threadId)!;
    const made = (await tool.handler({ text: "Audit", toAgent: "seo", doneWhen: ["Audit met bewijs (callId tcl_20c2eae9da0c4313b66b)", "CTR gemeten 28 dagen na de wijziging"] }, toolCtx(s.chief, run.id))) as { taskId: string };
    expect(s.orch.getTask(made.taskId)?.doneWhen).toEqual(["Audit met bewijs"]);
    expect(s.orch.state(made.taskId).understanding?.later).toEqual(["CTR gemeten 28 dagen na de wijziging"]);
    const own = await s.orch.submit({ text: "Meet de CTR", toAgentId: s.seo.id, doneWhen: ["CTR na 4 weken gemeten"], attachments: [] }, "user");
    expect(own.doneWhen).toEqual(["CTR na 4 weken gemeten"]);
    await s.scheduler.idle();
  });

  it("a task that finishes before the chat turn that created it still reports below that turn's reply", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let created: { taskId: string } | undefined;
    const s = setup(async (req, _n, run) => {
      if (!req.task && req.agent.isChiefOfStaff) {
        const tool = s.orch.tools().find((x) => x.descriptor.id === "task_create")!;
        created = (await tool.handler({ text: "Audit van de homepage", toAgent: "seo" }, toolCtx(req.agent, run.id))) as { taskId: string };
        await hold;
        return { text: "Ik heb er een taak van gemaakt." };
      }
      return done("Audit klaar: 3 problemen.");
    });
    const { threadId } = await s.orch.chat({ text: "Kun je de homepage laten checken?" });
    await tick(10);
    await s.scheduler.idle();
    expect(s.orch.getTask(created!.taskId)?.status).toBe("done");
    expect(s.threads.messages(threadId).map((m) => m.text)).toEqual(["Kun je de homepage laten checken?"]);
    release();
    await tick(10);
    const order = [["user", "Kun je de homepage laten checken?"], ["agent", "Ik heb er een taak van gemaakt."], ["agent", "Audit klaar: 3 problemen."]];
    expect(s.threads.messages(threadId).map((m) => [m.role, m.text])).toEqual(order);
    const live = s.seen.filter((e) => e.type === "message.created").map((e) => [(e.data as { role: string }).role, (e.data as { text: string }).text]);
    expect(live).toEqual(order);
    expect(s.threads.messages(threadId).at(-1)?.cards[0]).toMatchObject({ type: "task-result", data: { taskId: created!.taskId } });
  });

  it("a chat turn that hangs holds the task's result back for replyWaitMs at most", async () => {
    let created: { taskId: string } | undefined;
    const s = setup(
      async (req, _n, run) => {
        if (!req.task) {
          const tool = s.orch.tools().find((x) => x.descriptor.id === "task_create")!;
          created = (await tool.handler({ text: "Audit", toAgent: "seo" }, toolCtx(req.agent, run.id))) as { taskId: string };
          return never();
        }
        return done("Audit klaar.");
      },
      { limits: { replyWaitMs: 30 } },
    );
    const { threadId } = await s.orch.chat({ text: "Hoi" });
    await tick(10);
    await s.scheduler.idle();
    expect(s.orch.getTask(created!.taskId)?.status).toBe("done");
    await new Promise((r) => setTimeout(r, 60));
    expect(s.threads.messages(threadId).map((m) => m.text)).toEqual(["Hoi", "Audit klaar."]);
  });

  it("a task created outside a running chat turn reports at once", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const s = setup(async (req) => {
      if (!req.task) {
        await hold;
        return { text: "Later antwoord." };
      }
      return done("Klaar.");
    });
    const { threadId } = await s.orch.chat({ text: "Hoi" });
    await tick(10);
    const task = await s.orch.submit({ text: "Iets anders", toAgentId: s.seo.id, threadId, attachments: [] }, "user");
    await s.scheduler.idle();
    expect(s.orch.getTask(task.id)?.status).toBe("done");
    expect(s.threads.messages(threadId).map((m) => m.text)).toEqual(["Hoi", "Klaar."]);
    release();
    await tick(10);
    expect(s.threads.messages(threadId).map((m) => m.text)).toEqual(["Hoi", "Klaar.", "Later antwoord."]);
  });

  it("task_create reports back in the thread of the chat turn that called it", async () => {
    const s = setup((req, _n, run) => (req.task ? done("Klaar.") : { text: run.threadId ?? "" }));
    const a = s.threads.create(s.chief.id, "A");
    const b = s.threads.create(s.chief.id, "B");
    const ra = await s.orch.chat({ text: "a", threadId: a.id });
    await s.orch.chat({ text: "b", threadId: b.id });
    await tick(10);
    const tool = s.orch.tools().find((x) => x.descriptor.id === "task_create")!;
    await tool.handler({ text: "Audit van de homepage", toAgent: "seo" }, toolCtx(s.chief, ra.run.id));
    await s.scheduler.idle();
    expect(s.threads.messages(a.id).at(-1)?.text).toBe("Klaar.");
    expect(s.threads.messages(b.id).map((m) => m.text)).toEqual(["b", b.id]);
  });

  it("enforces mayContact and refuses task_create inside a task", async () => {
    const s = setup(() => done());
    const tool = s.orch.tools().find((x) => x.descriptor.id === "task_create")!;
    await expect(tool.handler({ text: "Schrijf iets", toAgent: "content" }, toolCtx(s.seo, "run_1"))).rejects.toMatchObject({ status: 403 });
    await expect(tool.handler({ text: "x", toAgent: "content" }, toolCtx(s.chief, "run_1", { taskId: "tsk_1" }))).rejects.toMatchObject({ status: 409 });
    const ok = (await tool.handler({ text: "Vraag aan chef", toAgent: "chief-of-staff" }, toolCtx(s.seo, "run_1"))) as { owner: string };
    expect(ok.owner).toBe("chief-of-staff");
    expect(s.orch.tools().map((x) => [x.descriptor.id, x.descriptor.action])).toEqual([
      ["task_create", "internal"], ["task_status", "read"], ["resource_claim", "internal"], ["kpi_record", "internal"],
    ]);
    expect(s.orch.tools().every((x) => x.descriptor.description.length > 20)).toBe(true);
    await s.scheduler.idle();
  });

  it("task_status shows a task to its owner, its creator, its ancestors and the chief only", async () => {
    const s = setup(never);
    const task = await s.orch.submit({ text: "Werk", toAgentId: s.seo.id, attachments: [] }, "user");
    const tool = s.orch.tools().find((x) => x.descriptor.id === "task_status")!;
    expect(await tool.handler({ taskId: task.id }, toolCtx(s.seo, "r"))).toMatchObject({ id: task.id, owner: "seo", status: expect.any(String) });
    expect(await tool.handler({ taskId: task.id }, toolCtx(s.chief, "r"))).toMatchObject({ id: task.id });
    await expect(tool.handler({ taskId: task.id }, toolCtx(s.content, "r"))).rejects.toMatchObject({ status: 404 });
  });

  it("resource_claim reports who holds a resource", async () => {
    const s = setup(never);
    const a = await s.orch.submit({ text: "A", toAgentId: s.seo.id, attachments: [] }, "user");
    const b = await s.orch.submit({ text: "B", toAgentId: s.content.id, attachments: [] }, "user");
    const tool = s.orch.tools().find((x) => x.descriptor.id === "resource_claim")!;
    expect(await tool.handler({ resources: ["site:q/page:/"] }, toolCtx(s.seo, "r", { taskId: a.id }))).toMatchObject({ ok: true });
    await expect(tool.handler({ resources: ["site:q/page:/"] }, toolCtx(s.content, "r", { taskId: b.id }))).rejects.toMatchObject({ name: "ToolFailure", output: { ok: false, heldBy: "seo" } });
    expect(s.orch.getTask(a.id)?.claims).toEqual(["site:q/page:/"]);
  });

  it("matches claims on the normalised resource key, so another spelling of the same page is held too", async () => {
    const s = setup(never, { models: (req) => (req.system?.includes("task contract") ? { title: "Titel", resources: ["site:warmtewijzer.example/warmtepomp-kosten/:title"] } : { verdict: "pass" }) });
    const a = await s.orch.submit({ text: "Verbeter de titel van /warmtepomp-kosten/", toAgentId: s.seo.id, attachments: [] }, "user");
    expect(a.claims).toEqual(["site:warmtewijzer.example/page:/warmtepomp-kosten"]);
    await tick(20);
    const b = await s.orch.submit({ text: "B", toAgentId: s.content.id, attachments: [] }, "user", { understanding: Understanding.parse({ title: "B" }) });
    expect(s.orch.claim(b.id, ["site:warmtewijzer.example/page:/warmtepomp-kosten/"])).toMatchObject({ ok: false, heldByTaskId: a.id });
    expect(s.orch.claim(b.id, ["site:warmtewijzer.example/warmtepomp-kosten/:meta-description"])).toMatchObject({ ok: false, heldByTaskId: a.id });
  });

  it("kpi_record stores tool-measured values as verified and other values as the agent's own claim", async () => {
    const s = setup(() => done());
    s.orch.goals.upsert({
      id: "gol_k", title: "Leads", ownerAgentId: s.seo.id, status: "active", reviewCron: "0 8 * * 1", milestones: [], description: "",
      kpis: [{ id: "kpi_l", name: "Leads", unit: "", target: 50, direction: "up", measure: "crm:leads" }],
      createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const tool = s.orch.tools().find((x) => x.descriptor.id === "kpi_record")!;
    const call: RecordedCall = { id: "call_1", toolId: "mcp:crm:count", runId: "run_k", at: "2026-02-15T10:00:00.000Z", ok: true };
    const verified = await tool.handler({ goalId: "gol_k", kpi: "leads", value: 12, callId: "call_1" }, toolCtx(s.seo, "run_k", { calls: [call] }));
    expect(verified).toMatchObject({ recorded: true, verified: true, at: call.at, target: 50 });
    const claimed = await tool.handler({ goalId: "gol_k", kpi: "kpi_l", value: 14, callId: "call_x" }, toolCtx(s.seo, "run_k", { calls: [call] }));
    expect(claimed).toMatchObject({ recorded: true, verified: false });
    const readings = s.orch.goals.readings("gol_k", "kpi_l");
    expect(readings.map((r) => [r.value, r.source.kind])).toEqual([[12, "tool"], [14, "agent"]]);
    expect(readings[0]?.source).toMatchObject({ ref: "call_1", title: "mcp:crm:count" });
    await expect(tool.handler({ goalId: "gol_k", kpi: "leads", value: 1 }, toolCtx(s.content, "run_c"))).rejects.toMatchObject({ status: 403 });
    await expect(tool.handler({ goalId: "gol_k", kpi: "omzet", value: 1 }, toolCtx(s.seo, "run_k"))).rejects.toMatchObject({ status: 404 });
  });
});
