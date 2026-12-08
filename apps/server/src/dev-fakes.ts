import { createHash, randomBytes } from "node:crypto";
import {
  ChangeRecord,
  Device,
  newId,
  nowIso,
  type AgentDefinition,
  type AgentRegistry,
  type AgentRuntime,
  type AgentStatus,
  type Approval,
  type ApprovalService,
  type AuditEntry,
  type AuditLog,
  type BudgetService,
  type ChangeLedger,
  type ChannelGateway,
  type ComputerService,
  type ComputerSession,
  type DecisionCouncil,
  type EventBus,
  type Goal,
  type GoalService,
  type KnowledgeService,
  type KpiReading,
  type LearningProposal,
  type Login,
  type McpHub,
  type McpServerConfig,
  type MemoryItem,
  type MemoryJournalEntry,
  type MemoryService,
  type Message,
  type ModelGateway,
  type Notifier,
  type Orchestrator,
  type Routine,
  type Run,
  type Scheduler,
  type SkillFeedback,
  type SkillService,
  type Task,
  type Team,
  type Thread,
  type ThreadStore,
  type ToolGate,
  type Vault,
} from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createAgentDrafter } from "./agent-drafter.ts";
import { buildDemoData, DEMO, type DemoData } from "./demo-data.ts";
import { createEventIndex } from "./event-index.ts";
import { defaultDirs } from "./paths.ts";
import type { Services, SkillAction } from "./services.ts";
import { createSettingsStore } from "./settings-store.ts";

export interface DevFakesDeps {
  /** Defaults to an in-memory database: demo data is never written to the user's TEAMBOT_HOME. */
  db?: Db;
  now?: () => Date;
  /** Stream chat replies and move submitted tasks along with timers (off in tests). Default true. */
  simulate?: boolean;
  /** Milliseconds between simulated steps. */
  stepMs?: number;
  promptsDir?: string;
}

export interface DevFakes {
  services: Services;
  data: DemoData;
  /** Clears simulation timers. */
  close(): void;
}

/**
 * In-memory fakes of every service, seeded with Dutch demo data, so the dashboard can be built and
 * demoed before the real packages are wired. They behave like the real services where the dashboard can
 * see it (events on the bus, state changes, approvals resolving), but do no real work.
 */
export function createDevFakes(deps: DevFakesDeps = {}): DevFakes {
  const db = deps.db ?? Db.memory();
  const bus = new EventLog(db);
  const now = deps.now ?? (() => new Date());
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

  // ── Registry ─────────────────────────────────────────────────────────────────────────────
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
  };

  // ── Threads ──────────────────────────────────────────────────────────────────────────────
  const threadMap = new Map(data.threads.map((t) => [t.id, t]));
  const messages: Message[] = [...data.messages];
  const threads: ThreadStore = {
    threads: (agentId) => [...threadMap.values()].filter((t) => !agentId || t.agentId === agentId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    messages: (threadId, limit) => {
      const all = messages.filter((m) => m.threadId === threadId);
      return limit ? all.slice(-limit) : all;
    },
    append(m) {
      const msg: Message = { ...m, id: newId("msg"), at: nowIso() };
      messages.push(msg);
      const t = threadMap.get(m.threadId);
      if (t) threadMap.set(t.id, { ...t, updatedAt: msg.at });
      bus.publish({ type: "message.created", agentId: m.agentId, runId: m.runId, data: msg });
      return msg;
    },
    create(agentId, title, channel = "app") {
      const t: Thread = { id: newId("thr"), agentId, title, channel, createdAt: nowIso(), updatedAt: nowIso() };
      threadMap.set(t.id, t);
      return t;
    },
  };

  // ── Runs ─────────────────────────────────────────────────────────────────────────────────
  const startRun = (agent: AgentDefinition, extra: { taskId?: string; threadId?: string }): Run => {
    const run: Run = { id: newId("run"), agentId: agent.id, ...extra, model: agent.model.primary, status: "running", skillsLoaded: [], usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, startedAt: nowIso() };
    runs.set(run.id, run);
    bus.publish({ type: "run.started", agentId: agent.id, runId: run.id, taskId: extra.taskId, data: run });
    return run;
  };
  const finishRun = (id: string, status: Run["status"], usage?: Run["usage"]) => {
    const r = runs.get(id);
    if (!r || r.status !== "running") return r;
    const done: Run = { ...r, status, endedAt: nowIso(), ...(usage ? { usage } : {}) };
    runs.set(id, done);
    bus.publish({ type: "run.finished", agentId: r.agentId, runId: r.id, taskId: r.taskId, data: done });
    return done;
  };
  const runtime: AgentRuntime = {
    async run(req) {
      const run = startRun(req.agent, { ...(req.task ? { taskId: req.task.id } : {}), ...(req.threadId ? { threadId: req.threadId } : {}) });
      return finishRun(run.id, "succeeded") ?? run;
    },
    async steer(runId, text) {
      const r = runs.get(runId);
      if (!r) throw Object.assign(new Error("run-not-found"), { status: 404 });
      if (r.status !== "running") throw Object.assign(new Error("run-not-running"), { status: 409 });
      bus.publish({ type: "system", agentId: r.agentId, runId, data: { level: "info", message: `steer: ${text.slice(0, 200)}` } });
    },
    async stop(runId) {
      const r = runs.get(runId);
      if (!r) throw Object.assign(new Error("run-not-found"), { status: 404 });
      finishRun(runId, "stopped");
      const st = statuses.get(r.agentId);
      if (st?.currentRunId === runId) setStatus({ agentId: r.agentId, state: "idle", spentTodayUsd: st.spentTodayUsd });
    },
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
    if (!t) throw Object.assign(new Error("task-not-found"), { status: 404 });
    return putTask({ ...t, ...patch, updatedAt: nowIso() });
  };
  const chief = () => registry.chiefOfStaff() ?? [...agents.values()][0]!;

  const orchestrator: Orchestrator = {
    goals,
    async submit(a, from) {
      const owner = (a.toAgentId && agents.get(a.toAgentId)) || chief();
      const t = putTask({
        id: newId("tsk"), title: a.text.slice(0, 80), goal: a.text, context: "", type: a.type ?? "general", doneWhen: a.doneWhen ?? [], requiredEvidence: [],
        ownerAgentId: owner.id, createdBy: from === "user" ? "user" : from, ...(a.goalId ? { goalId: a.goalId } : {}), priority: a.priority ?? "normal",
        budget: a.budget ?? {}, ...(a.deadline ? { deadline: a.deadline } : {}), status: "queued", step: "understand", claims: [],
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, createdAt: nowIso(), updatedAt: nowIso(),
      }, true);
      later(stepMs, () => {
        if (tasks.get(t.id)?.status !== "queued") return;
        const run = startRun(owner, { taskId: t.id });
        updateTask(t.id, { status: "running", step: "research" });
        later(stepMs * 4, () => {
          if (tasks.get(t.id)?.status !== "running") return;
          finishRun(run.id, "succeeded");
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
    async chat(input) {
      const agent = (input.agentId && agents.get(input.agentId)) || chief();
      const thread = (input.threadId && threadMap.get(input.threadId)) || threads.create(agent.id, input.text.slice(0, 60), input.channel ?? "app");
      threads.append({ threadId: thread.id, role: "user", text: input.text, cards: [] });
      const run = startRun(agent, { threadId: thread.id });
      const reply = `${agent.name} (demo): dit is de demo-omgeving met nepdata. In de echte versie pak ik "${input.text.slice(0, 120)}" nu op.`;
      const words = reply.split(/(?<= )/);
      const messageId = newId("msg");
      words.forEach((w, i) => later(stepMs / 4 * (i + 1), () => bus.publish({ type: "run.text", agentId: agent.id, runId: run.id, data: { delta: w, messageId } })));
      later(stepMs / 4 * (words.length + 1), () => {
        threads.append({ threadId: thread.id, role: "agent", agentId: agent.id, runId: run.id, text: reply, cards: [] });
        finishRun(run.id, "succeeded", { inputTokens: 1200, outputTokens: words.length * 2, cachedInputTokens: 800, costUsd: 0 });
      });
      return { run: runs.get(run.id) ?? run, threadId: thread.id };
    },
  };

  // ── Council & ledger ─────────────────────────────────────────────────────────────────────
  const decisions = data.decisions.map((d) => d.decision);
  const council: DecisionCouncil = {
    async deliberate(p) {
      const proposal = { ...p, id: newId("prp"), createdAt: nowIso() };
      const critique = { proposalId: proposal.id, criticModel: "demo:critic", strongestCounterArgument: "Demo-criticus: geen echte toetsing.", flawedPremises: [], missingData: [], necessity: "questionable" as const, verdict: "needs-data" as const, notes: "", createdAt: nowIso() };
      const decision = { id: newId("dec"), proposalId: proposal.id, final: proposal.recommendation, contradictsUser: false, needsUserApproval: true, status: "proposed" as const, createdAt: nowIso() };
      decisions.push(decision);
      bus.publish({ type: "decision.proposed", agentId: p.agentId, data: proposal });
      bus.publish({ type: "decision.critiqued", agentId: p.agentId, data: critique });
      bus.publish({ type: "decision.decided", agentId: p.agentId, data: decision });
      return { proposal, critique, decision };
    },
    list: (f) => decisions.filter((d) => !f?.status || d.status === f.status),
  };
  const changes = [...data.changes];
  const ledger: ChangeLedger = {
    async propose(agentId, p, taskId) {
      const cooling = changes.find((c) => c.resource === p.resource && c.kind === p.kind && c.cooldownUntil && c.cooldownUntil > nowIso());
      const rec = ChangeRecord.parse({ ...p, id: newId("chg"), agentId, ...(taskId ? { taskId } : {}), status: cooling ? "rejected" : "proposed", ...(cooling ? { rejectionReason: `cooldown until ${cooling.cooldownUntil}` } : {}), createdAt: nowIso() });
      changes.push(rec);
      bus.publish({ type: "change.recorded", agentId, data: rec });
      return rec;
    },
    markApplied(id, baseline) {
      const i = changes.findIndex((c) => c.id === id);
      if (i < 0) throw new Error("change-not-found");
      const c = changes[i]!;
      const next = { ...c, status: "measuring" as const, appliedAt: nowIso(), measureAt: new Date(Date.now() + c.measureAfterDays * 86_400_000).toISOString(), ...(baseline === undefined ? {} : { baseline }) };
      changes[i] = next;
      return next;
    },
    async evaluate(id, result) {
      const i = changes.findIndex((c) => c.id === id);
      if (i < 0) throw new Error("change-not-found");
      const c = changes[i]!;
      const verdict = result === undefined || c.baseline === undefined ? "inconclusive" : result > c.baseline ? "improved" : result < c.baseline ? "worse" : "no-effect";
      const next = { ...c, status: verdict === "improved" ? ("kept" as const) : ("reverted" as const), verdict: verdict as ChangeRecord["verdict"], ...(result === undefined ? {} : { result }) };
      changes[i] = next;
      return next;
    },
    list: (f) => changes.filter((c) => (!f?.resource || c.resource === f.resource) && (!f?.status || f.status.includes(c.status))).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
  };

  // ── Memory ───────────────────────────────────────────────────────────────────────────────
  const mem = new Map(data.memory.map((m) => [m.id, m]));
  const journal: MemoryJournalEntry[] = [];
  const log = (op: MemoryJournalEntry["op"], itemId: string, actor: string, before?: MemoryItem, after?: MemoryItem) => {
    journal.unshift({ id: newId("mjr"), op, itemId, ...(before ? { before } : {}), ...(after ? { after } : {}), actor, at: nowIso(), undone: false });
    bus.publish({ type: "memory.written", data: { itemId, op, kind: (after ?? before)?.kind ?? "fact" } });
  };
  const memory: MemoryService = {
    write(item, actor) {
      const before = item.id ? mem.get(item.id) : undefined;
      const next: MemoryItem = { ...item, id: item.id ?? newId("mem"), createdAt: before?.createdAt ?? nowIso(), updatedAt: nowIso() };
      mem.set(next.id, next);
      log(before ? "update" : "create", next.id, actor, before, next);
      return next;
    },
    supersede(oldId, next, actor) {
      const old = mem.get(oldId);
      const created = memory.write(next, actor);
      if (old) mem.set(oldId, { ...old, validUntil: nowIso(), supersededBy: created.id, updatedAt: nowIso() });
      return created;
    },
    get: (id) => mem.get(id),
    async search(q) {
      const terms = q.query.toLowerCase().split(/\s+/).filter(Boolean);
      return [...mem.values()]
        .filter((m) => (q.includeExpired || !m.validUntil) && (!q.kinds || q.kinds.includes(m.kind)))
        .map((item) => ({ item, score: terms.filter((t) => `${item.title ?? ""} ${item.content}`.toLowerCase().includes(t)).length / Math.max(1, terms.length) }))
        .filter((h) => h.score > 0 || terms.length === 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, q.limit)
        .map((h) => ({ ...h, why: "keyword" as const }));
    },
    async contextFor() {
      return [...mem.values()].filter((m) => m.kind === "profile" || m.pinned).map((m) => m.content);
    },
    async captureFromTurn() {
      return [];
    },
    journal: (limit = 100) => journal.slice(0, limit),
    undo(journalId, actor) {
      const e = journal.find((j) => j.id === journalId);
      if (!e || e.undone) throw Object.assign(new Error("journal-entry-not-undoable"), { status: 409 });
      if (e.before) mem.set(e.itemId, e.before);
      else mem.delete(e.itemId);
      e.undone = true;
      log("update", e.itemId, actor, e.after, e.before);
    },
    forget(id, actor) {
      const before = mem.get(id);
      mem.delete(id);
      log("forget", id, actor, before);
    },
    async dream() {
      return { merged: 0, promoted: 0, expired: 0, lessons: 0 };
    },
  };

  // ── Skills ───────────────────────────────────────────────────────────────────────────────
  const skillMap = new Map(data.skills.map((s) => [s.meta.id, s]));
  const feedback: SkillFeedback[] = [];
  const skills: SkillService = {
    list: () => [...skillMap.values()].map((s) => s.meta),
    get: (id) => skillMap.get(id)?.meta,
    async offer(agent, task) {
      const required = [...skillMap.values()].filter((s) => s.meta.requiredForTaskTypes.includes(task.type)).map((s) => s.meta.id);
      return { required, fixed: agent.skills, suggested: [] };
    },
    async load(skillId, runId) {
      const s = skillMap.get(skillId);
      if (!s) throw Object.assign(new Error("skill-not-found"), { status: 404 });
      bus.publish({ type: "run.skill.loaded", runId, data: { skillId, version: s.meta.version } });
      return { body: s.body, references: [], version: s.meta.version };
    },
    assertRequiredLoaded: () => ({ ok: true }),
    feedback(f) {
      const fb = { ...f, id: newId("sfb"), at: nowIso() };
      feedback.push(fb);
      bus.publish({ type: "skill.feedback", agentId: f.agentId, runId: f.runId, data: { skillId: f.skillId, verdict: f.verdict, reason: f.reason } });
      return fb;
    },
    stats: (skillId) => [...skillMap.values()].filter((s) => !skillId || s.meta.id === skillId).map((s) => s.stats),
    async install(source) {
      return { scan: { skillId: source.ref, verdict: "warn", findings: [{ rule: "other", file: "SKILL.md", excerpt: "Demo-omgeving: er wordt niets geïnstalleerd." }], scannedAt: nowIso() } };
    },
    async proposeVersion(skillId) {
      const s = skillMap.get(skillId);
      if (!s) throw Object.assign(new Error("skill-not-found"), { status: 404 });
      return { ...s.meta, status: "shadow" };
    },
    async curate() {
      return { merged: 0, archived: 0, proposals: 0 };
    },
  };
  const skillAdmin = {
    async act(skillId: string, action: SkillAction) {
      const s = skillMap.get(skillId);
      if (!s) throw Object.assign(new Error("skill-not-found"), { status: 404 });
      const patch: Partial<typeof s.meta> =
        action === "pin" ? { pinned: true } : action === "unpin" ? { pinned: false } : action === "disable" ? { status: "disabled" } : action === "archive" ? { status: "archived" } : { status: "active" };
      const meta = { ...s.meta, ...patch, updatedAt: nowIso() };
      skillMap.set(skillId, { ...s, meta });
      return meta;
    },
    async body(skillId: string) {
      const s = skillMap.get(skillId);
      if (!s) throw Object.assign(new Error("skill-not-found"), { status: 404 });
      return s.body;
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
    async runWatcher() {
      return [];
    },
    async search(query, agentId, limit = 20) {
      const q = query.toLowerCase();
      return data.knowledge.filter((k) => (!q || `${k.title} ${k.summary}`.toLowerCase().includes(q)) && (!agentId || k.relevance[agentId] !== undefined)).slice(0, limit);
    },
    async evaluateForwarded() {
      return { verdict: "unsure", reasoning: "Demo-omgeving: niets beoordeeld.", proposals: [] };
    },
    async reflect() {
      return [];
    },
    proposals: (status) => [...learning.values()].filter((l) => !status || l.status === status),
  };
  const learningAdmin = {
    async act(id: string, action: "approve" | "reject" | "rollback") {
      const l = learning.get(id);
      if (!l) throw Object.assign(new Error("learning-proposal-not-found"), { status: 404 });
      const status: LearningProposal["status"] = action === "approve" ? "shadow" : action === "reject" ? "rejected" : "rolled-back";
      const next = { ...l, status };
      learning.set(id, next);
      return next;
    },
  };

  // ── Scheduler ────────────────────────────────────────────────────────────────────────────
  const routineMap = new Map(data.routines.map((r) => [r.id, r]));
  const scheduler: Scheduler = {
    registerHandler() {},
    enqueue(queue, kind, payload, opts) {
      return { id: newId("job"), queue, kind, payload, status: "queued", attempts: 0, maxAttempts: opts?.maxAttempts ?? 3, runAt: opts?.runAt ?? nowIso(), createdAt: nowIso(), updatedAt: nowIso() };
    },
    signal: () => 0,
    routines: () => [...routineMap.values()],
    upsertRoutine(r: Routine) {
      routineMap.set(r.id, r);
      return r;
    },
    removeRoutine(id) {
      routineMap.delete(id);
    },
    calendar: (from, to) => [...routineMap.values()].filter((r) => r.enabled).flatMap((r) => occurrences(r, new Date(from), new Date(to)).map((at) => ({ routineId: r.id, at }))).sort((a, b) => a.at.localeCompare(b.at)),
    start() {},
    async stop() {},
  };

  // ── Security ─────────────────────────────────────────────────────────────────────────────
  const approvalMap = new Map(data.approvals.map((a) => [a.id, a]));
  const waiters = new Map<string, ((a: Approval) => void)[]>();
  const approvals: ApprovalService = {
    request(a) {
      const ap: Approval = { ...a, id: newId("apr"), status: "pending", createdAt: nowIso() };
      approvalMap.set(ap.id, ap);
      bus.publish({ type: "approval.requested", agentId: ap.agentId, runId: ap.runId, taskId: ap.taskId, data: ap });
      return ap;
    },
    decide(id, approve, scope, via) {
      const a = approvalMap.get(id);
      if (!a) throw Object.assign(new Error("approval-not-found"), { status: 404 });
      const next: Approval = { ...a, status: approve ? "approved" : "denied", scope, decidedVia: via, decidedAt: nowIso() };
      approvalMap.set(id, next);
      bus.publish({ type: "approval.resolved", agentId: a.agentId, runId: a.runId, taskId: a.taskId, data: next });
      if (a.taskId && tasks.get(a.taskId)?.status === "waiting-approval") updateTask(a.taskId, { status: approve ? "running" : "blocked" });
      const st = statuses.get(a.agentId);
      if (st?.state === "waiting-approval") setStatus({ ...st, state: approve ? "working" : "idle", detail: undefined });
      for (const w of waiters.get(id) ?? []) w(next);
      waiters.delete(id);
      return next;
    },
    pending: () => [...approvalMap.values()].filter((a) => a.status === "pending").sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    waitFor(id, signal) {
      const a = approvalMap.get(id);
      if (!a) return Promise.reject(Object.assign(new Error("approval-not-found"), { status: 404 }));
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
  const vault: Vault = {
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
  const audit = createMemoryAudit();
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
  };
  const toolGate: ToolGate = {
    register() {},
    unregister() {},
    toolsFor: () => [],
    async call(call) {
      return { callId: call.id, ok: false, error: "demo: tools are not executed", gate: "denied", durationMs: 0, costUsd: 0 };
    },
  };

  // ── Computer, MCP, channels ──────────────────────────────────────────────────────────────
  const sessions = new Map<string, ComputerSession>(data.computers.map((c) => [c.agentId, c]));
  const computer: ComputerService = {
    async acquire(agentId) {
      const s: ComputerSession = sessions.get(agentId) ?? { id: newId("cmp"), agentId, kind: "browser-profile", state: "ready", startedAt: nowIso() };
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
      return { viewUrl: `about:blank#demo-login-station-${loginId}` };
    },
    tools: () => [],
  };
  const mcpServers = new Map<string, McpServerConfig>();
  const mcp: McpHub = {
    servers: () => [...mcpServers.values()],
    async upsert(cfg) {
      mcpServers.set(cfg.id, cfg);
    },
    async remove(id) {
      mcpServers.delete(id);
    },
    async connectAll() {},
    async serveTeamBotTools() {
      return { stdioCommand: [], httpUrl: "" };
    },
  };
  const gateway = createMemoryGateway(data.devices);
  const notifier: Notifier = {
    notify(n) {
      bus.publish({ type: "notification", data: n });
    },
  };

  const models: ModelGateway = {
    async *stream() {
      yield { type: "text", delta: "Demo-omgeving: geen echt model." };
      yield { type: "finish", reason: "stop", usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, model: "demo:none" };
    },
    async generate(req) {
      const text = req.messages.flatMap((m) => m.parts).map((p) => (p.type === "text" ? p.text : "")).join(" ").trim();
      const json = req.responseSchema ? demoDraft(text) : undefined;
      return { text: json ? JSON.stringify(json) : "Demo-omgeving: geen echt model.", ...(json ? { json } : {}), usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, model: "demo:none" };
    },
    async embed(texts) {
      return texts.map(() => [0]);
    },
    async resolve() {
      return "demo:none";
    },
    async status() {
      return data.providers;
    },
  };

  const settings = createSettingsStore({ db });
  const services: Services = {
    bus,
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
    events: createEventIndex({ db }),
    settings,
    templates: { list: () => data.templates },
    drafter: createAgentDrafter({ models, registry, promptsDir: deps.promptsDir ?? defaultDirs.prompts, defaultLanguage: () => settings.get().locale }),
    skillAdmin,
    learningAdmin,
    decisionRecords: {
      records: (f) => {
        const byProposal = new Map(data.decisions.map((d) => [d.proposal.id, d]));
        return decisions
          .filter((d) => !f?.status || d.status === f.status)
          .map((decision) => ({ decision, proposal: byProposal.get(decision.proposalId)?.proposal, critique: byProposal.get(decision.proposalId)?.critique }))
          .filter((r): r is { decision: typeof r.decision; proposal: NonNullable<typeof r.proposal>; critique: NonNullable<typeof r.critique> } => !!r.proposal && !!r.critique);
      },
    },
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

/** Publishes the demo history so the event log, run traces and decision lookups have something to show. */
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

function demoDraft(description: string) {
  const name = description.split(/[.,:;\n]/)[0]!.trim().slice(0, 40) || "Nieuwe agent";
  return {
    name,
    slug: name,
    role: description.slice(0, 160),
    description: "Concept uit de demo-omgeving; controleer en pas aan voor het opslaan.",
    instructions: `# ${name}\n\n${description}\n\nNiets doen is een geldige uitkomst. Wijzig niets zonder reden, bewijs en meetmoment.`,
    skills: [],
    tools: [],
    autonomy: 1,
  };
}

/** Hash-chained audit log in memory: hash = sha256(prevHash + canonical JSON of the rest). */
export function createMemoryAudit(): AuditLog & { appendAt(at: string, actor: string, action: string, subject?: string, data?: Record<string, unknown>): AuditEntry } {
  const entries: AuditEntry[] = [];
  const hashOf = (e: Omit<AuditEntry, "hash">) => createHash("sha256").update(e.prevHash + JSON.stringify({ seq: e.seq, at: e.at, actor: e.actor, action: e.action, subject: e.subject ?? null, data: e.data })).digest("hex");
  const appendAt = (at: string, actor: string, action: string, subject?: string, data: Record<string, unknown> = {}) => {
    const prevHash = entries.at(-1)?.hash ?? "0".repeat(64);
    const partial = { seq: entries.length + 1, at, actor, action, ...(subject ? { subject } : {}), data, prevHash };
    const entry: AuditEntry = { ...partial, hash: hashOf(partial) };
    entries.push(entry);
    return entry;
  };
  return {
    appendAt,
    append: (actor, action, subject, data) => appendAt(nowIso(), actor, action, subject, data),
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

/** Pairing codes (8 chars, 5 minutes, single use) and hashed device tokens, in memory. */
export function createMemoryGateway(initial: Device[] = [], now: () => number = Date.now): ChannelGateway {
  const devices = new Map(initial.map((d) => [d.id, d]));
  const tokens = new Map<string, string>();
  const codes = new Map<string, number>();
  const hash = (t: string) => createHash("sha256").update(t).digest("hex");
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return {
    adapters: () => ["app"],
    async send() {},
    createPairingCode() {
      const code = [...randomBytes(8)].map((b) => alphabet[b % alphabet.length]).join("");
      const expires = now() + 5 * 60_000;
      codes.set(code, expires);
      return { code, expiresAt: new Date(expires).toISOString(), qrPayload: `teambot://pair?code=${code}` };
    },
    redeemPairingCode(code, d) {
      const exp = codes.get(code);
      codes.delete(code);
      if (exp === undefined || exp < now()) return undefined;
      const device = Device.parse({ ...d, id: newId("dev"), pairedAt: new Date(now()).toISOString(), revoked: false });
      const token = randomBytes(32).toString("base64url");
      devices.set(device.id, device);
      tokens.set(hash(token), device.id);
      return { device, token };
    },
    devices: () => [...devices.values()],
    revokeDevice(id) {
      const d = devices.get(id);
      if (d) devices.set(id, { ...d, revoked: true });
    },
    verifyDeviceToken(token) {
      const id = tokens.get(hash(token));
      const d = id ? devices.get(id) : undefined;
      return d && !d.revoked ? d : undefined;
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

function cronMatcher(expr: string): ((d: Date) => boolean) | undefined {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return undefined;
  const ranges: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
  const sets = parts.map((p, i) => field(p, ranges[i]![0], ranges[i]![1]));
  if (sets.some((s) => !s)) return undefined;
  const [min, hour, dom, mon, dow] = sets as Set<number>[];
  return (d) => min!.has(d.getMinutes()) && hour!.has(d.getHours()) && dom!.has(d.getDate()) && mon!.has(d.getMonth() + 1) && dow!.has(d.getDay());
}

function field(src: string, lo: number, hi: number): Set<number> | undefined {
  const out = new Set<number>();
  for (const part of src.split(",")) {
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) return undefined;
    const step = m[2] ? Number(m[2]) : 1;
    const [a, b] = m[1] === "*" ? [lo, hi] : m[1]!.includes("-") ? m[1]!.split("-").map(Number) as [number, number] : [Number(m[1]), m[2] ? hi : Number(m[1])];
    if (a < lo || b > hi || a > b || step < 1) return undefined;
    for (let v = a; v <= b; v += step) out.add(hi === 7 && v === 7 ? 0 : v);
  }
  return out;
}

export { DEMO };
