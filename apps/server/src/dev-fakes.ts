import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  AgentDefinition,
  ChangeKind,
  ChangeProposal,
  ChangeRecord,
  Device,
  HELLO_PROOF_CONTEXT,
  ServiceError,
  newId,
  nowIso,
  systemClock,
  type AgentRegistry,
  type AgentStatus,
  type Approval,
  type AuditEntry,
  type AuditLog,
  type BudgetService,
  type ChangeLedger,
  type ChangeLedgerStats,
  type ChannelSender,
  type ChannelSettings,
  type ChannelStatus,
  type Clock,
  type ComputerSession,
  type Critique,
  type Decision,
  type DecisionCouncil,
  type DeviceView,
  type EventBus,
  type Frame,
  type Goal,
  type GoalService,
  type HostControl,
  type Job,
  type KnowledgeService,
  type KpiReading,
  type LearningProposal,
  type LocalEmbeddingStatus,
  type Login,
  type McpServerConfig,
  type McpServerStatus,
  type MemoryItem,
  type MemoryJournalEntry,
  type MemoryService,
  type Message,
  type ModelGateway,
  type Orchestrator,
  type Proposal,
  type Routine,
  type Run,
  type Scheduler,
  type SkillFeedback,
  type SkillService,
  type Task,
  type TaskStepRecord,
  type Team,
  type Thread,
  type ThreadStore,
} from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { buildDemoData, DEMO, type DemoData } from "./demo-data.ts";
import type { LocalEmbeddingService, ServerApprovalService, ServerChannelGateway, ServerToolGate, ServerVault, Services } from "./services.ts";
import { createSettingsStore } from "./settings-store.ts";
import type { ComputerHandle, McpHandle, NotifierHandle, RuntimeHandle } from "./wiring/types.ts";

export interface DevFakesDeps {
  /** Defaults to an in-memory database: demo data is never written to the user's TEAMBOT_HOME. */
  db?: Db;
  now?: Clock;
  /** Stream chat replies and move submitted tasks along with timers (off in tests). Default true. */
  simulate?: boolean;
  /** Milliseconds between simulated steps. */
  stepMs?: number;
  /** Addresses phones reach the engine at, put into pairing QR codes (network access). */
  pairingHosts?: () => string[];
}

export interface DevFakes {
  services: Services;
  data: DemoData;
  /** Clears simulation timers. */
  close(): void;
}

const notFound = (what: string) => new ServiceError("not-found", 404, `${what} not found`);
const conflict = (code: string, message: string) => new ServiceError(code, 409, message);

/**
 * In-memory fakes of every service, seeded with Dutch demo data, so the dashboard can be built and demoed without
 * the real packages. They behave like the real services where the dashboard can see it (events on the bus, state
 * changes, approvals resolving, rejected change records, the kill switch), but do no real work.
 */
export function createDevFakes(deps: DevFakesDeps = {}): DevFakes {
  const db = deps.db ?? Db.memory();
  const now = deps.now ?? systemClock;
  const ts = () => nowIso(now);
  const bus = new EventLog(db, { now });
  const simulate = deps.simulate ?? true;
  const stepMs = deps.stepMs ?? 600;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (ms: number, fn: () => void) => {
    if (!simulate) return fn();
    const t = setTimeout(() => {
      timers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    timers.add(t);
  };
  const data = buildDemoData(now());

  const agents = new Map(data.agents.map((a) => [a.id, a]));
  const statuses = new Map(data.statuses.map((s) => [s.agentId, s]));
  const teams = new Map(data.teams.map((t) => [t.id, t]));
  const tasks = new Map(data.tasks.map((t) => [t.id, t]));
  const runs = new Map(data.runs.map((r) => [r.run.id, r.run]));
  const spent = new Map(Object.entries(data.spentToday));

  const setStatus = (s: AgentStatus) => {
    statuses.set(s.agentId, s);
    bus.publish({ type: "agent.status", agentId: s.agentId, data: s });
  };
  const chief = () => registry.chiefOfStaff() ?? [...agents.values()][0]!;

  // ── Registry ─────────────────────────────────────────────────────────────────────────────
  const newAgent = (name: string, role: string, overrides: Partial<AgentDefinition>): AgentDefinition => {
    const base = slugify(overrides.slug ?? name);
    let slug = base;
    for (let i = 2; [...agents.values()].some((a) => a.slug === slug); i++) slug = `${base}-${i}`;
    const at = ts();
    return AgentDefinition.parse({
      model: chief().model,
      ...overrides,
      id: overrides.id ?? newId("agt"),
      slug,
      name: overrides.name ?? name,
      role: overrides.role ?? role.slice(0, 160),
      isChiefOfStaff: false,
      createdAt: at,
      updatedAt: at,
    });
  };
  const registry: AgentRegistry = {
    list: () => [...agents.values()],
    get: (idOrSlug) => agents.get(idOrSlug) ?? [...agents.values()].find((a) => a.slug === idOrSlug),
    upsert(a) {
      agents.set(a.id, a);
      bus.publish({ type: "agent.updated", agentId: a.id, data: a });
      return a;
    },
    remove(id) {
      agents.delete(id);
      statuses.delete(id);
    },
    chiefOfStaff: () => [...agents.values()].find((a) => a.isChiefOfStaff),
    teams: () => [...teams.values()],
    upsertTeam(t: Team) {
      teams.set(t.id, t);
      return t;
    },
    status: (id) => statuses.get(id) ?? { agentId: id, state: "idle", spentTodayUsd: spent.get(id) ?? 0 },
    templates: () => data.templates,
    installTemplate(slug, overrides = {}) {
      const tpl = data.templates.find((t) => t.slug === slug);
      if (!tpl) throw notFound("template");
      return registry.upsert(newAgent(tpl.name, tpl.description, overrides));
    },
    async draftAgent(description) {
      const name = description.split(/[.,:;\n]/)[0]!.trim().slice(0, 40) || "Nieuwe agent";
      // Like the real registry: a draft starts low (autonomy 1) and every non-read action stays on "ask".
      return newAgent(name, description, {
        description: "Concept uit de demo-omgeving; controleer en pas aan voor het opslaan.",
        instructions: `# ${name}\n\n${description}\n\nNiets doen is een geldige uitkomst. Wijzig niets zonder reden, bewijs en meetmoment.`,
        reportsTo: chief().id,
        autonomy: 1,
      });
    },
  };

  // ── Threads ──────────────────────────────────────────────────────────────────────────────
  const threadMap = new Map(data.threads.map((t) => [t.id, t]));
  const messages: Message[] = [...data.messages];
  const threads: ThreadStore = {
    threads: (agentId) => [...threadMap.values()].filter((t) => !agentId || t.agentId === agentId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    get: (id) => threadMap.get(id),
    messages: (threadId, limit) => {
      const all = messages.filter((m) => m.threadId === threadId);
      return limit ? all.slice(-limit) : all;
    },
    append(m) {
      const msg: Message = { ...m, id: newId("msg"), at: ts() };
      messages.push(msg);
      const t = threadMap.get(m.threadId);
      if (t) threadMap.set(t.id, { ...t, updatedAt: msg.at });
      bus.publish({ type: "message.created", agentId: m.agentId, runId: m.runId, data: msg });
      return msg;
    },
    create(agentId, title, channel = "app") {
      const t: Thread = { id: newId("thr"), agentId, title, channel, createdAt: ts(), updatedAt: ts() };
      threadMap.set(t.id, t);
      return t;
    },
  };

  // ── Runs ─────────────────────────────────────────────────────────────────────────────────
  const startRun = (agent: AgentDefinition, extra: { taskId?: string; threadId?: string }): Run => {
    const run: Run = {
      id: newId("run"), agentId: agent.id, ...extra, model: agent.model.primary, status: "running", skillsLoaded: [],
      usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, startedAt: ts(),
    };
    runs.set(run.id, run);
    bus.publish({ type: "run.started", agentId: agent.id, runId: run.id, taskId: extra.taskId, data: run });
    return run;
  };
  const finishRun = (id: string, status: Run["status"], usage?: Run["usage"]) => {
    const r = runs.get(id);
    if (!r || r.status !== "running") return r;
    const done: Run = { ...r, status, endedAt: ts(), ...(usage ? { usage } : {}) };
    runs.set(id, done);
    bus.publish({ type: "run.finished", agentId: r.agentId, runId: r.id, taskId: r.taskId, data: done });
    return done;
  };
  const runtime: RuntimeHandle = {
    start(req) {
      const run = startRun(req.agent, { ...(req.task ? { taskId: req.task.id } : {}), ...(req.threadId ? { threadId: req.threadId } : {}) });
      const done = new Promise<Run>((resolve) => later(stepMs, () => resolve(finishRun(run.id, "succeeded") ?? run)));
      return { run, done };
    },
    run: (req) => runtime.start(req).done,
    async steer(runId, text) {
      const r = runs.get(runId);
      if (!r) throw notFound("run");
      if (r.status !== "running") throw conflict("run-not-running", "the run has already ended");
      bus.publish({ type: "system", agentId: r.agentId, runId, data: { level: "info", message: `steer: ${text.slice(0, 200)}` } });
    },
    async stop(runId) {
      const r = runs.get(runId);
      if (!r) throw notFound("run");
      finishRun(runId, "stopped");
      const st = statuses.get(r.agentId);
      if (st?.currentRunId === runId) setStatus({ agentId: r.agentId, state: "idle", spentTodayUsd: st.spentTodayUsd });
    },
    get: (id) => runs.get(id),
    list: (f) =>
      [...runs.values()]
        .filter((r) => (!f?.agentId || r.agentId === f.agentId) && (!f?.taskId || r.taskId === f.taskId) && (!f?.status || f.status.includes(r.status)))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .slice(0, f?.limit ?? 500),
    recover: () => [],
    async close() {},
  };

  // ── Orchestrator & goals ─────────────────────────────────────────────────────────────────
  const goalMap = new Map(data.goals.map((g) => [g.id, g]));
  const readings: KpiReading[] = [...data.readings];
  const goals: GoalService = {
    list: () => [...goalMap.values()],
    get: (id) => goalMap.get(id),
    upsert(g: Goal) {
      goalMap.set(g.id, g);
      return g;
    },
    remove(id) {
      goalMap.delete(id);
    },
    recordReading(r) {
      readings.push(r);
    },
    readings: (goalId, kpiId) => readings.filter((r) => r.goalId === goalId && (!kpiId || r.kpiId === kpiId)),
  };
  const putTask = (t: Task, created = false) => {
    tasks.set(t.id, t);
    bus.publish({ type: created ? "task.created" : "task.updated", agentId: t.ownerAgentId, taskId: t.id, data: t });
    return t;
  };
  const updateTask = (id: string, patch: Partial<Task>) => {
    const t = tasks.get(id);
    if (!t) throw notFound("task");
    return putTask({ ...t, ...patch, updatedAt: ts() });
  };
  const steps: TaskStepRecord[] = [];

  const orchestrator: Orchestrator = {
    goals,
    async submit(a, from) {
      const owner = (a.toAgentId && agents.get(a.toAgentId)) || chief();
      const t = putTask({
        id: newId("tsk"), title: a.text.slice(0, 80), goal: a.text, context: "", type: a.type ?? "general", doneWhen: a.doneWhen ?? [], requiredEvidence: [],
        ownerAgentId: owner.id, createdBy: from === "user" ? "user" : from, ...(a.goalId ? { goalId: a.goalId } : {}), ...(a.routineId ? { routineId: a.routineId } : {}),
        priority: a.priority ?? "normal", budget: a.budget ?? {}, ...(a.deadline ? { deadline: a.deadline } : {}), status: "queued", step: "understand", claims: [],
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, createdAt: ts(), updatedAt: ts(),
      }, true);
      later(stepMs, () => {
        if (tasks.get(t.id)?.status !== "queued") return;
        const run = startRun(owner, { taskId: t.id });
        updateTask(t.id, { status: "running", step: "research" });
        later(stepMs * 4, () => {
          if (tasks.get(t.id)?.status !== "running") return;
          finishRun(run.id, "succeeded");
          steps.push({ taskId: t.id, step: "report", runId: run.id, output: { outcome: "succeeded" }, at: ts() });
          updateTask(t.id, { status: "done", step: "report", result: { outcome: "succeeded", summary: "Demo-omgeving: taak afgerond zonder echt werk.", evidence: [], followUps: [] } });
        });
      });
      return t;
    },
    getTask: (id) => tasks.get(id),
    listTasks: (f) =>
      [...tasks.values()]
        .filter((t) => (!f?.agentId || t.ownerAgentId === f.agentId) && (!f?.goalId || t.goalId === f.goalId) && (!f?.status || f.status.includes(t.status)))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    async cancel(id) {
      updateTask(id, { status: "cancelled" });
    },
    async pause(id) {
      updateTask(id, { status: "paused" });
    },
    async resume(id) {
      const t = tasks.get(id);
      if (t?.status === "paused") updateTask(id, { status: "queued" });
    },
    async answer(taskId, text) {
      const t = tasks.get(taskId);
      if (!t) throw notFound("task");
      if (t.status !== "waiting-user") throw conflict("task-not-waiting", "this task is not waiting for an answer");
      steps.push({ taskId, step: "answer", output: { text }, at: ts() });
      return updateTask(taskId, { status: "queued" });
    },
    steps: (taskId) => steps.filter((s) => s.taskId === taskId),
    async chat(input) {
      const agent = (input.agentId && agents.get(input.agentId)) || chief();
      const thread = (input.threadId && threadMap.get(input.threadId)) || threads.create(agent.id, input.text.slice(0, 60), input.channel ?? "app");
      threads.append({ threadId: thread.id, role: "user", text: input.text, cards: [] });
      const run = startRun(agent, { threadId: thread.id });
      const reply = `${agent.name} (demo): dit is de demo-omgeving met nepdata. In de echte versie pak ik "${input.text.slice(0, 120)}" nu op.`;
      const words = reply.split(/(?<= )/);
      const messageId = newId("msg");
      words.forEach((w, i) => later((stepMs / 4) * (i + 1), () => bus.publish({ type: "run.text", agentId: agent.id, runId: run.id, data: { delta: w, messageId } })));
      later((stepMs / 4) * (words.length + 1), () => {
        threads.append({ threadId: thread.id, role: "agent", agentId: agent.id, runId: run.id, text: reply, cards: [] });
        finishRun(run.id, "succeeded", { inputTokens: 1200, outputTokens: words.length * 2, cachedInputTokens: 800, costUsd: 0 });
      });
      return { run: runs.get(run.id) ?? run, threadId: thread.id };
    },
  };

  // ── Council & ledger ─────────────────────────────────────────────────────────────────────
  const decisions = data.decisions.map((d) => d.decision);
  const proposals = new Map<string, { proposal: Proposal; critique: Critique }>(data.decisions.map((d) => [d.proposal.id, { proposal: d.proposal, critique: d.critique }]));
  const council: DecisionCouncil = {
    async deliberate(p) {
      const proposal = { ...p, id: newId("prp"), createdAt: ts() } as Proposal;
      const critique: Critique = {
        proposalId: proposal.id, criticModel: "demo:critic", strongestCounterArgument: "Demo-criticus: geen echte toetsing.", flawedPremises: [], missingData: [],
        necessity: "questionable", verdict: "needs-data", notes: "", createdAt: ts(),
      };
      const decision: Decision = { id: newId("dec"), proposalId: proposal.id, final: proposal.recommendation, contradictsUser: false, warnings: ["demo: no real critic"], needsUserApproval: true, status: "proposed", createdAt: ts() };
      decisions.push(decision);
      proposals.set(proposal.id, { proposal, critique });
      bus.publish({ type: "decision.proposed", agentId: p.agentId, data: proposal });
      bus.publish({ type: "decision.critiqued", agentId: p.agentId, data: critique });
      bus.publish({ type: "decision.decided", agentId: p.agentId, data: decision });
      return { proposal, critique, decision };
    },
    list: (f) => decisions.filter((d) => !f?.status || d.status === f.status),
    records: (f) =>
      decisions
        .filter((d) => !f?.status || f.status.includes(d.status))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, f?.limit ?? 100)
        .flatMap((decision) => {
          const p = proposals.get(decision.proposalId);
          return p ? [{ decision, ...p }] : [];
        }),
  };
  const changes = [...data.changes];
  const ledger: ChangeLedger = {
    async propose(agentId, p, taskId) {
      // Like the real ledger: an invalid or premature proposal becomes a rejected record, never an exception.
      const valid = ChangeProposal.safeParse(p);
      const cooling = changes.find((c) => c.resource === p.resource && c.kind === p.kind && c.cooldownUntil && c.cooldownUntil > ts());
      const rejection: Pick<ChangeRecord, "rejectionCode" | "rejectionReason"> | undefined = !valid.success
        ? { rejectionCode: (p.evidence ?? []).length === 0 ? "missing-evidence" : "invalid", rejectionReason: valid.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }
        : cooling
          ? { rejectionCode: "cooldown", rejectionReason: `cooldown until ${cooling.cooldownUntil}` }
          : undefined;
      const kind = ChangeKind.safeParse(p.kind);
      const rec = ChangeRecord.parse({
        ...p,
        // A rejected record keeps what the agent sent; only fields the record cannot hold get a neutral value.
        resource: typeof p.resource === "string" && p.resource.length >= 3 ? p.resource : "unknown",
        kind: kind.success ? kind.data : "other",
        problem: p.problem ?? "",
        expectedEffect: p.expectedEffect ?? "",
        metric: p.metric ?? "",
        rollbackPlan: p.rollbackPlan ?? "",
        measureAfterDays: Number.isInteger(p.measureAfterDays) && p.measureAfterDays > 0 ? p.measureAfterDays : 1,
        evidence: ChangeRecord.shape.evidence.safeParse(p.evidence).data ?? [],
        id: newId("chg"),
        agentId,
        ...(taskId ? { taskId } : {}),
        status: rejection ? "rejected" : "proposed",
        ...(rejection ?? {}),
        createdAt: ts(),
      });
      changes.push(rec);
      bus.publish({ type: "change.recorded", agentId, data: rec });
      return rec;
    },
    get: (id) => changes.find((c) => c.id === id),
    authorize(id, by) {
      const c = changes.find((x) => x.id === id);
      if (!c) return { ok: false, reason: "unknown change" };
      if (c.agentId !== by.agentId) return { ok: false, reason: "proposed by another agent" };
      if (c.status === "proposed" || ((c.status === "applied" || c.status === "measuring") && c.taskId !== undefined && c.taskId === by.taskId)) return { ok: true, record: c };
      return { ok: false, reason: `change is ${c.status}` };
    },
    markApplied(id, baseline) {
      const i = changes.findIndex((c) => c.id === id);
      if (i < 0) throw notFound("change");
      const c = changes[i]!;
      const next = { ...c, status: "measuring" as const, appliedAt: ts(), measureAt: new Date(now().getTime() + c.measureAfterDays * 86_400_000).toISOString(), ...(baseline === undefined ? {} : { baseline }) };
      changes[i] = next;
      return next;
    },
    async evaluate(id, result) {
      const i = changes.findIndex((c) => c.id === id);
      if (i < 0) throw notFound("change");
      const c = changes[i]!;
      const verdict = result === undefined || c.baseline === undefined ? "inconclusive" : result > c.baseline ? "improved" : result < c.baseline ? "worse" : "no-effect";
      const next = { ...c, status: verdict === "improved" ? ("kept" as const) : ("reverted" as const), verdict: verdict as ChangeRecord["verdict"], measuredAt: ts(), ...(result === undefined ? {} : { result }) };
      changes[i] = next;
      return next;
    },
    list: (f) =>
      changes
        .filter((c) => (!f?.resource || c.resource === f.resource) && (!f?.agentId || c.agentId === f.agentId) && (!f?.status || f.status.includes(c.status)))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    stats: (f) => changeStats(changes.filter((c) => (!f?.agentId || c.agentId === f.agentId) && (!f?.since || c.createdAt >= f.since))),
  };

  // ── Memory ───────────────────────────────────────────────────────────────────────────────
  const mem = new Map(data.memory.map((m) => [m.id, m]));
  const journal: MemoryJournalEntry[] = [];
  const log = (op: MemoryJournalEntry["op"], itemId: string, actor: string, before?: MemoryItem, after?: MemoryItem) => {
    journal.unshift({ id: newId("mjr"), op, itemId, ...(before ? { before } : {}), ...(after ? { after } : {}), actor, at: ts(), undone: false });
    bus.publish({ type: "memory.written", data: { itemId, op, kind: (after ?? before)?.kind ?? "fact" } });
  };
  const memory: MemoryService = {
    write(item, actor) {
      const before = item.id ? mem.get(item.id) : undefined;
      const next = { ...item, id: item.id ?? newId("mem"), createdAt: before?.createdAt ?? ts(), updatedAt: ts() } as MemoryItem;
      mem.set(next.id, next);
      log(before ? "update" : "create", next.id, actor, before, next);
      return next;
    },
    supersede(oldId, next, actor) {
      const old = mem.get(oldId);
      const created = memory.write(next, actor);
      if (old) mem.set(oldId, { ...old, validUntil: ts(), supersededBy: created.id, updatedAt: ts() });
      return created;
    },
    get: (id) => mem.get(id),
    async search(q) {
      const terms = (q.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);
      return [...mem.values()]
        .filter((m) => (q.includeExpired || !m.validUntil) && (!q.kinds || q.kinds.includes(m.kind)))
        .map((item) => ({ item, score: terms.filter((t) => `${item.title ?? ""} ${item.content}`.toLowerCase().includes(t)).length / Math.max(1, terms.length) }))
        .filter((h) => h.score > 0 || terms.length === 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, q.limit ?? 20)
        .map((h) => ({ ...h, why: "keyword" as const }));
    },
    async contextFor() {
      return [...mem.values()].filter((m) => m.kind === "profile" || m.pinned).map((m) => m.content);
    },
    async captureFromTurn() {
      return [];
    },
    journal: (limit = 100) => journal.slice(0, limit),
    history: (itemId) => journal.filter((j) => j.itemId === itemId).reverse(),
    undo(journalId, actor) {
      const e = journal.find((j) => j.id === journalId);
      if (!e) throw notFound("journal entry");
      if (e.undone) throw conflict("already-undone", "this change was already undone");
      if (e.before) mem.set(e.itemId, e.before);
      else mem.delete(e.itemId);
      e.undone = true;
      log("update", e.itemId, actor, e.after, e.before);
    },
    undoBatch(batchId, actor) {
      const batch = journal.filter((j) => j.batchId === batchId);
      if (batch.length === 0) throw notFound(`batch ${batchId}`);
      const failed: { id: string; error: string }[] = [];
      let undone = 0;
      for (const e of batch.filter((j) => !j.undone)) {
        try {
          memory.undo(e.id, actor);
          undone++;
        } catch (err) {
          failed.push({ id: e.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
      return { undone, failed };
    },
    forget(id, actor) {
      const before = mem.get(id);
      mem.delete(id);
      log("forget", id, actor, before);
    },
    async dream() {
      return { merged: 0, promoted: 0, expired: 0, lessons: 0, batchId: newId("dream") };
    },
  };

  // ── Skills ───────────────────────────────────────────────────────────────────────────────
  const skillMap = new Map(data.skills.map((s) => [s.meta.id, s]));
  const feedback: SkillFeedback[] = [];
  const loads: { runId: string; skillId: string; version: string; at: string }[] = [];
  const skills: SkillService = {
    list: () => [...skillMap.values()].map((s) => s.meta),
    get: (id) => skillMap.get(id)?.meta,
    async offer(agent, task) {
      const required = [...skillMap.values()].filter((s) => s.meta.requiredForTaskTypes.includes(task.type)).map((s) => s.meta.id);
      return { required, fixed: agent.skills, suggested: [] };
    },
    async load(skillId, runId) {
      const s = skillMap.get(skillId);
      if (!s) throw notFound("skill");
      loads.push({ runId, skillId, version: s.meta.version, at: ts() });
      bus.publish({ type: "run.skill.loaded", runId, data: { skillId, version: s.meta.version } });
      return { body: s.body, references: [], version: s.meta.version };
    },
    async body(skillId) {
      const s = skillMap.get(skillId);
      if (!s) throw notFound("skill");
      return s.body;
    },
    loadsForRun: (runId) => loads.filter((l) => l.runId === runId).map(({ skillId, version, at }) => ({ skillId, version, at })),
    assertRequiredLoaded: () => ({ ok: true }),
    feedback(f) {
      const fb = { ...f, id: newId("sfb"), at: ts() };
      feedback.push(fb);
      bus.publish({ type: "skill.feedback", agentId: f.agentId, runId: f.runId, data: { skillId: f.skillId, verdict: f.verdict, reason: f.reason } });
      return fb;
    },
    recordOutcome() {},
    stats: (skillId) => [...skillMap.values()].filter((s) => !skillId || s.meta.id === skillId).map((s) => s.stats),
    async install(source) {
      return { scan: { skillId: source.ref, verdict: "warn", findings: [{ rule: "other", severity: "low", file: "SKILL.md", excerpt: "Demo-omgeving: er wordt niets geïnstalleerd." }], scannedAt: ts() } };
    },
    async create(input) {
      return { scan: { skillId: input.name, verdict: "warn", findings: [{ rule: "other", severity: "low", file: "SKILL.md", excerpt: "Demo-omgeving: er wordt niets aangemaakt." }], scannedAt: ts() } };
    },
    async proposeVersion(skillId) {
      const s = skillMap.get(skillId);
      if (!s) throw notFound("skill");
      return { ...s.meta, status: "shadow" };
    },
    async act(skillId, action) {
      const s = skillMap.get(skillId);
      if (!s) throw notFound("skill");
      const patch: Partial<typeof s.meta> =
        action === "pin" ? { pinned: true } : action === "unpin" ? { pinned: false } : action === "disable" ? { status: "disabled" } : action === "archive" ? { status: "archived" } : { status: "active" };
      const meta = { ...s.meta, ...patch, updatedAt: ts() };
      skillMap.set(skillId, { ...s, meta });
      return meta;
    },
    async curate() {
      return { merged: 0, archived: 0, proposals: 0 };
    },
  };

  // ── Knowledge ────────────────────────────────────────────────────────────────────────────
  const watcherMap = new Map(data.watchers.map((w) => [w.id, w]));
  const learning = new Map(data.learning.map((l) => [l.id, l]));
  const knowledge: KnowledgeService = {
    watchers: () => [...watcherMap.values()],
    upsertWatcher(w) {
      watcherMap.set(w.id, w);
      return w;
    },
    removeWatcher: (id) => watcherMap.delete(id),
    async runWatcher() {
      return [];
    },
    async search(query, agentId, limit = 20) {
      const q = query.toLowerCase();
      return data.knowledge.filter((k) => (!q || `${k.title} ${k.summary}`.toLowerCase().includes(q)) && (!agentId || k.relevance[agentId] !== undefined)).slice(0, limit);
    },
    get: (id) => data.knowledge.find((k) => k.id === id),
    async evaluateForwarded() {
      return { verdict: "unsure", reasoning: "Demo-omgeving: niets beoordeeld.", proposals: [] };
    },
    async reflect() {
      return [];
    },
    proposals: (status) => [...learning.values()].filter((l) => !status || l.status === status),
    async act(id, action) {
      const l = learning.get(id);
      if (!l) throw notFound("learning proposal");
      const status: LearningProposal["status"] = action === "approve" ? "shadow" : action === "reject" ? "rejected" : "rolled-back";
      const next = { ...l, status };
      learning.set(id, next);
      return next;
    },
  };

  // ── Scheduler ────────────────────────────────────────────────────────────────────────────
  const routineMap = new Map(data.routines.map((r) => [r.id, r]));
  const jobs = new Map<string, Job>();
  const trimSlashes = (p: string) => p.trim().replace(/^\/+|\/+$/g, "");
  const scheduler: Scheduler = {
    registerHandler() {},
    enqueue(queue, kind, payload, opts) {
      const job: Job = {
        id: newId("job"), queue, kind, payload, status: "queued", attempts: 0, maxAttempts: opts?.maxAttempts ?? 3, runAt: opts?.runAt ?? ts(),
        ...(opts?.agentId ? { agentId: opts.agentId } : {}), ...(opts?.routineId ? { routineId: opts.routineId } : {}), createdAt: ts(), updatedAt: ts(),
      };
      jobs.set(job.id, job);
      return job;
    },
    signal: () => 0,
    getJob: (id) => jobs.get(id),
    jobs: (f) =>
      [...jobs.values()]
        .filter((j) => (!f?.queue || j.queue === f.queue) && (!f?.agentId || j.agentId === f.agentId) && (!f?.routineId || j.routineId === f.routineId) && (!f?.status || f.status.includes(j.status)))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, f?.limit ?? 100),
    cancel(id) {
      const j = jobs.get(id);
      if (!j || j.status === "succeeded" || j.status === "failed" || j.status === "cancelled") return false;
      jobs.set(id, { ...j, status: "cancelled", updatedAt: ts() });
      return true;
    },
    pause() {},
    resume() {},
    routines: () => [...routineMap.values()],
    upsertRoutine(r: Routine) {
      routineMap.set(r.id, r);
      return r;
    },
    removeRoutine(id) {
      routineMap.delete(id);
    },
    calendar: (from, to) =>
      [...routineMap.values()]
        .filter((r) => r.enabled)
        .flatMap((r) => occurrences(r, new Date(from), new Date(to)).map((at) => ({ routineId: r.id, at })))
        .sort((a, b) => a.at.localeCompare(b.at)),
    handleWebhook(path, body, opts = {}) {
      const p = trimSlashes(path);
      const hits = [...routineMap.values()].filter(
        (r) => r.enabled && r.trigger.kind === "webhook" && trimSlashes(r.trigger.path) === p && (opts.authenticated === true || (r.trigger.token !== undefined && r.trigger.token === opts.token)),
      );
      // Unknown paths answer like a wrong token, so paths cannot be probed.
      if (hits.length === 0 && opts.authenticated !== true) throw new ServiceError("unauthorized", 401, "webhook token missing or wrong");
      const jobIds = hits.map((r) => scheduler.enqueue("routines", "routine.run", { routineId: r.id, body: body ?? null }, { routineId: r.id }).id);
      return { matched: hits.length, jobIds };
    },
    start() {},
    async stop() {},
  };

  // ── Security ─────────────────────────────────────────────────────────────────────────────
  const approvalMap = new Map(data.approvals.map((a) => [a.id, a]));
  const waiters = new Map<string, ((a: Approval) => void)[]>();
  const approvals: ServerApprovalService = {
    request(a) {
      const ap: Approval = { ...a, id: newId("apr"), status: "pending", createdAt: ts(), expiresAt: new Date(now().getTime() + 86_400_000).toISOString() };
      approvalMap.set(ap.id, ap);
      bus.publish({ type: "approval.requested", agentId: ap.agentId, runId: ap.runId, taskId: ap.taskId, data: ap });
      return ap;
    },
    decide(id, approve, scope, via) {
      const a = approvalMap.get(id);
      if (!a) throw notFound("approval");
      if (a.status !== "pending") return a;
      const next: Approval = { ...a, status: approve ? "approved" : "denied", scope, decidedVia: via, decidedAt: ts() };
      approvalMap.set(id, next);
      bus.publish({ type: "approval.resolved", agentId: a.agentId, runId: a.runId, taskId: a.taskId, data: next });
      if (a.taskId && tasks.get(a.taskId)?.status === "waiting-approval") updateTask(a.taskId, { status: approve ? "running" : "blocked" });
      const st = statuses.get(a.agentId);
      if (st?.state === "waiting-approval") {
        const { detail: _detail, ...rest } = st;
        setStatus({ ...rest, state: approve ? "working" : "idle" });
      }
      for (const w of waiters.get(id) ?? []) w(next);
      waiters.delete(id);
      return next;
    },
    get: (id) => approvalMap.get(id),
    pending: () => [...approvalMap.values()].filter((a) => a.status === "pending").sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    decided: (opts = {}) =>
      [...approvalMap.values()]
        .filter((a) => a.status !== "pending" && (a.decidedAt ?? a.createdAt) >= (opts.since ?? ""))
        .sort((a, b) => (b.decidedAt ?? b.createdAt).localeCompare(a.decidedAt ?? a.createdAt))
        .slice(0, opts.limit ?? 20),
    waitFor(id, signal) {
      const a = approvalMap.get(id);
      if (!a) return Promise.reject(notFound("approval"));
      if (a.status !== "pending") return Promise.resolve(a);
      if (signal?.aborted) return Promise.reject(new Error("aborted"));
      return new Promise((resolve, reject) => {
        const done = (x: Approval) => {
          signal?.removeEventListener("abort", onAbort);
          resolve(x);
        };
        const onAbort = () => {
          waiters.set(id, (waiters.get(id) ?? []).filter((w) => w !== done));
          reject(new Error("aborted"));
        };
        waiters.set(id, [...(waiters.get(id) ?? []), done]);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
  };
  const loginMap = new Map(data.logins.map((l) => [l.id, l]));
  const secrets = new Map<string, Record<string, string>>();
  const vault: ServerVault = {
    logins: () => [...loginMap.values()],
    upsertLogin(l: Login) {
      loginMap.set(l.id, l);
      return l;
    },
    async setSecret(id, s) {
      secrets.set(id, { ...s });
    },
    async getSecret(id) {
      return secrets.get(id);
    },
    async removeLogin(id) {
      loginMap.delete(id);
      secrets.delete(id);
    },
  };
  const audit = createMemoryAudit(now);
  for (const e of data.audit) audit.appendAt(e.at, e.actor, e.action, e.subject, e.data);
  const budget: BudgetService = {
    record(agentId, usage) {
      spent.set(agentId, (spent.get(agentId) ?? 0) + usage.costUsd);
    },
    allow: (agentId) => {
      const limit = agents.get(agentId)?.budget.usdPerDay;
      return limit === undefined || (spent.get(agentId) ?? 0) < limit;
    },
    spent: (scope) => {
      if (scope.agentId) return spent.get(scope.agentId) ?? 0;
      const ids = scope.teamId ? [...agents.values()].filter((a) => a.teamId === scope.teamId).map((a) => a.id) : [...spent.keys()];
      const day = ids.reduce((sum, id) => sum + (spent.get(id) ?? 0), 0);
      return scope.period === "month" ? day * 9.5 : day;
    },
    usage(scope) {
      return { usd: budget.spent(scope), tokens: 0, subscriptionTokens: 0, turns: 0 };
    },
  };
  let halted = false;
  const toolGate: ServerToolGate = {
    register() {},
    unregister() {},
    toolsFor: () => [],
    search: () => [],
    async call(call) {
      return { callId: call.id, ok: false, error: halted ? "stopped: all agents were stopped" : "demo: tools are not executed", gate: "denied", durationMs: 0, costUsd: 0 };
    },
    stopAll() {
      halted = true;
      return { aborted: 0 };
    },
    resumeAll() {
      halted = false;
    },
    halted: () => halted,
  };

  // ── Computer, MCP, channels ──────────────────────────────────────────────────────────────
  const sessions = new Map<string, ComputerSession>(data.computers.map((c) => [c.agentId, c]));
  let host: HostControl = { state: "free", queue: [] };
  const setHost = (next: HostControl) => {
    host = next;
    bus.publish({ type: "host.control", data: host });
    return host;
  };
  const computer: ComputerHandle = {
    async acquire(agentId) {
      const s: ComputerSession = sessions.get(agentId) ?? { id: newId("cmp"), agentId, kind: "browser-profile", state: "ready", startedAt: ts() };
      const next = { ...s, state: "ready" as const };
      sessions.set(agentId, next);
      return next;
    },
    async release(agentId) {
      const s = sessions.get(agentId);
      if (s) sessions.set(agentId, { ...s, state: "stopped" });
    },
    sessions: () => [...sessions.values()],
    async applyLogins(agentId) {
      const allowed = [...loginMap.values()].filter((l) => l.allowedAgentIds.includes(agentId));
      return { applied: allowed.filter((l) => l.status === "ok").map((l) => l.id), missing: allowed.filter((l) => l.status !== "ok").map((l) => l.id) };
    },
    async startLoginStation(loginId) {
      return { viewUrl: `/api/v1/logins/${encodeURIComponent(loginId)}/station/live` };
    },
    async finishLoginStation(loginId) {
      return { saved: false, status: loginMap.get(loginId)?.status ?? "needs-login" };
    },
    async cancelLoginStation() {},
    screencast: (_agentId, signal) => demoFrames(signal),
    stationScreencast: (_loginId, signal) => demoFrames(signal),
    hostState: () => host,
    allowHost: (ms) => setHost({ state: "free", queue: [], ...(ms ? { since: ts() } : {}) }),
    stopHost: () => setHost({ state: "free", queue: [], stoppedUntil: new Date(now().getTime() + 10 * 60_000).toISOString() }),
    reportPresence() {},
    tools: () => [],
    async checkLogins() {
      return [];
    },
    workspace: (agentId) => `demo://workspaces/${agentId}`,
    async close() {},
  };
  const mcpServers = new Map<string, McpServerConfig>();
  const mcpStatus = (cfg: McpServerConfig): McpServerStatus => ({ id: cfg.id, label: cfg.label, state: cfg.enabled ? "idle" : "disabled", toolCount: 0, deferred: false, attempts: 0 });
  const mcp: McpHandle = {
    servers: () => [...mcpServers.values()],
    status: (id) => [...mcpServers.values()].filter((c) => !id || c.id === id).map(mcpStatus),
    async upsert(cfg) {
      mcpServers.set(cfg.id, cfg);
      return mcpStatus(cfg);
    },
    async remove(id) {
      mcpServers.delete(id);
    },
    async startAuth() {
      return {};
    },
    async connectAll() {},
    async serveTeamBotTools() {
      return { stdioCommand: [], httpUrl: "" };
    },
    async issueRunAccess() {
      throw new ServiceError("not-available", 503, "demo: no MCP server");
    },
    async close() {},
  };
  const gateway = createMemoryGateway(data.devices, () => now().getTime(), data.senders, deps.pairingHosts);
  const notifier: NotifierHandle = {
    notify(n) {
      bus.publish({ type: "notification", data: n });
    },
    reportPresence: (p) => (p.locked || p.idleSeconds > 300 ? "away" : "pc"),
    async webPushPublicKey() {
      return undefined;
    },
    async flushSummary() {
      return { count: 0 };
    },
    notifyFromAgent: () => "summary",
    async testPush() {
      return gateway.devices().filter((d) => d.hasPush && !d.revoked).map((d) => ({ deviceId: d.id, name: d.name, ok: false, error: "demo: no notifications are sent" }));
    },
    close() {},
  };

  const models: ModelGateway = {
    async *stream() {
      yield { type: "text", delta: "Demo-omgeving: geen echt model." };
      yield { type: "finish", reason: "stop", usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, model: "demo:none" };
    },
    async generate() {
      return { text: "Demo-omgeving: geen echt model.", usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, model: "demo:none" };
    },
    async embed(texts) {
      return { vectors: texts.map(() => [0]), model: "demo:none" };
    },
    async resolve() {
      return "demo:none";
    },
    async status() {
      return data.providers;
    },
  };

  const settings = createSettingsStore({ db, now });
  let embeddingState: LocalEmbeddingStatus["state"] = "missing";
  const embeddings: LocalEmbeddingService = {
    async status() {
      const allowDownload = settings.get().embeddings.allowModelDownload;
      return { model: "transformers:Xenova/multilingual-e5-small", inUse: true, allowDownload, state: embeddingState, source: "huggingface.co", sizeMb: 130 };
    },
    async download() {
      if (!settings.get().embeddings.allowModelDownload) throw new ServiceError("download-off", 409, "downloading the local embedding model is off in Settings");
      // The demo downloads nothing: the model is simply there.
      embeddingState = "present";
      return embeddings.status();
    },
    async apply() {},
  };
  const services: Services = {
    bus,
    settings,
    models,
    runtime,
    orchestrator,
    registry,
    threads,
    council,
    ledger,
    memory,
    skills,
    knowledge,
    scheduler,
    approvals,
    vault,
    audit,
    budget,
    computer,
    mcp,
    gateway,
    notifier,
    toolGate,
    embeddings,
  };

  seedEvents(bus, data);
  return {
    services,
    data,
    close() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
  };
}

/** Publishes the demo history so the event log and run traces have something to show. */
function seedEvents(bus: EventBus, data: DemoData): void {
  for (const { run, evidenceTool } of data.runs) {
    const base = { agentId: run.agentId, runId: run.id, taskId: run.taskId };
    bus.publish({ type: "run.started", ...base, data: { ...run, status: "running", endedAt: undefined } });
    for (const s of run.skillsLoaded) bus.publish({ type: "run.skill.loaded", ...base, data: { skillId: s.skillId, version: s.version } });
    if (evidenceTool) {
      const callId = `cal_${run.id}`;
      bus.publish({ type: "run.tool.call", ...base, data: { id: callId, runId: run.id, agentId: run.agentId, taskId: run.taskId, toolId: evidenceTool.toolId, input: evidenceTool.input, at: run.startedAt } });
      bus.publish({ type: "run.tool.result", ...base, data: { callId, ok: true, output: evidenceTool.output, gate: "allowed", durationMs: 840, costUsd: 0 } });
    }
    if (run.status !== "running") {
      bus.publish({ type: "run.usage", ...base, data: run.usage });
      bus.publish({ type: "run.finished", ...base, data: run });
    }
  }
  for (const d of data.decisions) {
    bus.publish({ type: "decision.proposed", agentId: d.proposal.agentId, data: d.proposal });
    bus.publish({ type: "decision.critiqued", agentId: d.proposal.agentId, data: d.critique });
    bus.publish({ type: "decision.decided", agentId: d.proposal.agentId, data: d.decision });
  }
  for (const a of data.approvals) bus.publish({ type: "approval.requested", agentId: a.agentId, runId: a.runId, taskId: a.taskId, data: a });
}

export function slugify(text: string): string {
  return (
    text
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "agent"
  );
}

/** The counts behind the anti-busy metric (ChangeLedgerStats). */
export function changeStats(changes: ChangeRecord[]): ChangeLedgerStats {
  const count = <K extends string>(values: (K | undefined)[]) => {
    const out: Partial<Record<K, number>> = {};
    for (const v of values) if (v) out[v] = (out[v] ?? 0) + 1;
    return out;
  };
  const rejected = changes.filter((c) => c.status === "rejected");
  const applied = changes.filter((c) => c.appliedAt !== undefined);
  const busy = rejected.filter((c) => c.rejectionCode === "not-needed" || c.rejectionCode === "cooldown").length + applied.filter((c) => c.verdict === "no-effect").length;
  return {
    proposed: changes.length,
    rejected: rejected.length,
    rejectedBy: count(rejected.map((c) => c.rejectionCode)),
    applied: applied.length,
    kept: changes.filter((c) => c.status === "kept").length,
    reverted: changes.filter((c) => c.status === "reverted").length,
    verdicts: count(changes.map((c) => c.verdict)),
    busyRate: changes.length === 0 ? null : busy / changes.length,
  };
}

/** 1x1 grey baseline JPEG for the demo live views. */
const DEMO_JPEG = Uint8Array.from(
  Buffer.from(
    "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
    "base64",
  ),
);

/** One frame a second until the signal aborts. */
async function* demoFrames(signal?: AbortSignal): AsyncIterable<Frame> {
  while (!signal?.aborted) {
    yield { data: DEMO_JPEG, mime: "image/jpeg", width: 1, height: 1, at: Date.now() };
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 1000);
      signal?.addEventListener("abort", () => {
        clearTimeout(t);
        resolve();
      }, { once: true });
    });
  }
}

/** Hash-chained audit log in memory: hash = sha256(prevHash + canonical JSON of the rest). */
export function createMemoryAudit(now: Clock = systemClock): AuditLog & { appendAt(at: string, actor: string, action: string, subject?: string, data?: Record<string, unknown>): AuditEntry } {
  const entries: AuditEntry[] = [];
  const hashOf = (e: Omit<AuditEntry, "hash">) =>
    createHash("sha256").update(e.prevHash + JSON.stringify({ seq: e.seq, at: e.at, actor: e.actor, action: e.action, subject: e.subject ?? null, data: e.data })).digest("hex");
  const appendAt = (at: string, actor: string, action: string, subject?: string, data: Record<string, unknown> = {}) => {
    const prevHash = entries.at(-1)?.hash ?? "0".repeat(64);
    const partial = { seq: entries.length + 1, at, actor, action, ...(subject ? { subject } : {}), data, prevHash };
    const entry: AuditEntry = { ...partial, hash: hashOf(partial) };
    entries.push(entry);
    return entry;
  };
  return {
    appendAt,
    append: (actor, action, subject, data) => appendAt(nowIso(now), actor, action, subject, data),
    verify() {
      let prev = "0".repeat(64);
      for (const e of entries) {
        const { hash, ...rest } = e;
        if (e.prevHash !== prev || hashOf(rest) !== hash) return { ok: false, brokenAt: e.seq };
        prev = hash;
      }
      return { ok: true };
    },
    list: (fromSeq = 0, limit = 500) => entries.filter((e) => e.seq > fromSeq).slice(0, limit),
  };
}

/** Pairing codes (8 chars, 5 minutes, single use), hashed device tokens and channel settings, in memory. */
export function createMemoryGateway(
  initial: Device[] = [],
  now: () => number = Date.now,
  initialSenders: ChannelSender[] = [],
  pairingHosts: () => string[] = () => [],
): ServerChannelGateway {
  const devices = new Map(initial.map((d) => [d.id, d]));
  const tokens = new Map<string, string>();
  const codes = new Map<string, number>();
  const senders = new Map(initialSenders.map((s) => [`${s.channel}:${s.senderId}`, s]));
  let channels: ChannelSettings = {};
  const hash = (t: string) => createHash("sha256").update(t).digest("hex");
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const view = ({ pushToken, ...d }: Device): DeviceView => ({ ...d, hasPush: pushToken !== undefined });
  const status = (): ChannelStatus[] => [
    { kind: "app", state: "running" },
    ...(channels.telegram?.enabled ? [{ kind: "telegram" as const, state: "error" as const, error: "demo: no channels are connected" }] : []),
    ...(channels.email?.enabled ? [{ kind: "email" as const, state: "error" as const, error: "demo: no channels are connected" }] : []),
  ];
  return {
    adapters: () => ["app"],
    async send() {},
    async configure(next) {
      channels = next;
      return status();
    },
    status,
    createPairingCode() {
      const code = [...randomBytes(8)].map((b) => alphabet[b % alphabet.length]).join("");
      const expires = now() + 5 * 60_000;
      codes.set(code, expires);
      const hosts = pairingHosts().map((h) => `&host=${encodeURIComponent(h)}`).join("");
      return { code, expiresAt: new Date(expires).toISOString(), qrPayload: `teambot://pair?code=${code}${hosts}` };
    },
    redeemPairingCode(code, d) {
      const exp = codes.get(code);
      codes.delete(code);
      if (exp === undefined || exp < now()) return undefined;
      const device = Device.parse({ ...d, id: newId("dev"), pairedAt: new Date(now()).toISOString(), revoked: false });
      const token = randomBytes(32).toString("base64url");
      devices.set(device.id, device);
      tokens.set(hash(token), device.id);
      return { device: view(device), token };
    },
    devices: () => [...devices.values()].map(view),
    setPushToken(id, pushToken) {
      const d = devices.get(id);
      if (!d || d.revoked) return undefined;
      const { pushToken: _old, ...rest } = d;
      const next: Device = pushToken ? { ...rest, pushToken } : rest;
      devices.set(id, next);
      return view(next);
    },
    revokeDevice(id) {
      const d = devices.get(id);
      if (d) devices.set(id, { ...d, revoked: true });
    },
    verifyDeviceToken(token) {
      const id = tokens.get(hash(token));
      const d = id ? devices.get(id) : undefined;
      return d && !d.revoked ? d : undefined;
    },
    helloProof(deviceId, nonce) {
      if (!devices.get(deviceId) || devices.get(deviceId)!.revoked) return undefined;
      const tokenHash = [...tokens].find(([, id]) => id === deviceId)?.[0];
      return tokenHash ? createHmac("sha256", Buffer.from(tokenHash, "hex")).update(`${HELLO_PROOF_CONTEXT}\n${deviceId}\n${nonce}`).digest("hex") : undefined;
    },
    senders: () => [...senders.values()],
    revokeSender(channel, senderId) {
      const key = `${channel}:${senderId}`;
      const s = senders.get(key);
      if (s) senders.set(key, { ...s, revoked: true });
    },
    async start() {},
    async stop() {},
  };
}

/** Upcoming runs of a routine in [from, to) for the calendar: cron (5 fields), interval and once triggers. */
export function occurrences(r: Routine, from: Date, to: Date, max = 500): string[] {
  const t = r.trigger;
  const out: string[] = [];
  if (t.kind === "once") {
    const at = new Date(t.at);
    return at >= from && at < to ? [at.toISOString()] : [];
  }
  if (t.kind === "interval") {
    const step = t.everyMinutes * 60_000;
    const anchor = new Date(r.createdAt).getTime();
    let at = anchor + Math.max(0, Math.ceil((from.getTime() - anchor) / step)) * step;
    for (; at < to.getTime() && out.length < max; at += step) out.push(new Date(at).toISOString());
    return out;
  }
  if (t.kind !== "cron") return out;
  const match = cronMatcher(t.expr);
  if (!match) return out;
  const d = new Date(from);
  d.setSeconds(0, 0);
  if (d < from) d.setMinutes(d.getMinutes() + 1);
  for (; d < to && out.length < max; d.setMinutes(d.getMinutes() + 1)) if (match(d)) out.push(d.toISOString());
  return out;
}

export function cronMatcher(expr: string): ((d: Date) => boolean) | undefined {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const ranges: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  const sets = parts.map((p, i) => field(p, ranges[i]![0], ranges[i]![1]));
  if (sets.some((s) => !s)) return undefined;
  const [min, hour, dom, mon, dow] = sets as Set<number>[];
  // Standard cron: when both day fields are restricted, a day matches if EITHER does ("0 9 1 * 1" = the 1st or Mondays).
  const restricted = parts[2] !== "*" && parts[4] !== "*";
  const dayOk = (d: Date) => (restricted ? dom!.has(d.getDate()) || dow!.has(d.getDay()) : dom!.has(d.getDate()) && dow!.has(d.getDay()));
  return (d) => min!.has(d.getMinutes()) && hour!.has(d.getHours()) && mon!.has(d.getMonth() + 1) && dayOk(d);
}

function field(src: string, lo: number, hi: number): Set<number> | undefined {
  const out = new Set<number>();
  for (const part of src.split(",")) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) return undefined;
    const step = m[2] ? Number(m[2]) : 1;
    const [a, b] = m[1] === "*" ? [lo, hi] : m[1]!.includes("-") ? (m[1]!.split("-").map(Number) as [number, number]) : [Number(m[1]), m[2] ? hi : Number(m[1])];
    if (a < lo || b > hi || a > b || step < 1) return undefined;
    for (let v = a; v <= b; v += step) out.add(hi === 7 && v === 7 ? 0 : v);
  }
  return out;
}

export { DEMO };
