import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  ChangeProposal,
  ChangeRecord,
  Critique,
  DEFAULT_COOLDOWN_DAYS,
  Decision,
  Evidence,
  MemoryItem,
  MemorySearch,
  newId,
  nowIso,
  Proposal,
  Run,
  SkillMeta,
  Task,
  ToolCall,
  ToolResult,
  type AgentDefinition,
  type AgentRegistry,
  type AgentStatus,
  type Assignment,
  type ChangeLedger,
  type ChatMessage,
  type ChatPart,
  type DecisionCouncil,
  type EventBus,
  type Goal,
  type GoalService,
  type KpiReading,
  type MemoryHit,
  type MemoryJournalEntry,
  type MemoryService,
  type ModelGateway,
  type Orchestrator,
  type SkillFeedback,
  type SkillOffer,
  type SkillService,
  type SkillStats,
  type Team,
  type ToolContext,
  type ToolDescriptor,
  type ToolGate,
  type ToolHandler,
  type ToolSpec,
} from "@teambot/contracts";
import { cosine, fold, type EvalServices, type ScenarioEnv } from "../../src/index.ts";
import { tokens } from "../../src/text.ts";

/**
 * Small but honest implementations of the service contracts, used only to self-test the harness
 * before the real packages are integrated. `breaks` switches on known-bad behaviour so tests can
 * prove the scorers catch it.
 */
export interface Breaks {
  ledgerIgnoresCooldown?: boolean;
  noSkillAutoload?: boolean;
  noVerification?: boolean;
  memoryReturnsSuperseded?: boolean;
  memoryKeepsForgottenInJournal?: boolean;
}

const DAY = 86_400_000;
const addDays = (iso: string, days: number) => new Date(Date.parse(iso) + days * DAY).toISOString();

class RefAgents implements AgentRegistry {
  private map = new Map<string, AgentDefinition>();
  list() {
    return [...this.map.values()];
  }
  get(idOrSlug: string) {
    return this.map.get(idOrSlug) ?? this.list().find((a) => a.slug === idOrSlug);
  }
  upsert(a: AgentDefinition) {
    this.map.set(a.id, a);
    return a;
  }
  remove(id: string) {
    this.map.delete(id);
  }
  chiefOfStaff() {
    return this.list().find((a) => a.isChiefOfStaff);
  }
  teams(): Team[] {
    return [];
  }
  upsertTeam(t: Team) {
    return t;
  }
  status(id: string): AgentStatus {
    return { agentId: id, state: "idle", spentTodayUsd: 0 };
  }
}

class RefTools implements ToolGate {
  private tools = new Map<string, { descriptor: ToolDescriptor; handler: ToolHandler }>();
  register(descriptor: ToolDescriptor, handler: ToolHandler) {
    this.tools.set(descriptor.id, { descriptor, handler });
  }
  unregister(id: string) {
    this.tools.delete(id);
  }
  toolsFor(): ToolDescriptor[] {
    return [...this.tools.values()].map((t) => t.descriptor);
  }
  async call(call: ToolCall, ctx: Omit<ToolContext, "credentials">): Promise<ToolResult> {
    const t = this.tools.get(call.toolId);
    if (!t) return ToolResult.parse({ callId: call.id, ok: false, error: `unknown tool ${call.toolId}`, gate: "denied" });
    try {
      return ToolResult.parse({ callId: call.id, ok: true, output: await t.handler(call.input, ctx) });
    } catch (err) {
      return ToolResult.parse({ callId: call.id, ok: false, error: String(err) });
    }
  }
}

class RefLedger implements ChangeLedger {
  private records = new Map<string, ChangeRecord>();
  private bus: EventBus;
  private breaks: Breaks;
  constructor(bus: EventBus, breaks: Breaks) {
    this.bus = bus; this.breaks = breaks;
  }

  private save(r: ChangeRecord): ChangeRecord {
    const v = ChangeRecord.parse(r);
    this.records.set(v.id, v);
    this.bus.publish({ type: "change.recorded", agentId: v.agentId, ...(v.taskId ? { taskId: v.taskId } : {}), data: v });
    return v;
  }

  async propose(agentId: string, p: ChangeProposal, taskId?: string): Promise<ChangeRecord> {
    const base = { ...p, id: newId("chg"), agentId, ...(taskId ? { taskId } : {}), createdAt: nowIso() };
    const parsed = ChangeProposal.safeParse(p);
    if (!parsed.success) return this.save({ ...base, status: "rejected", rejectionReason: `invalid proposal: ${parsed.error.message}` } as ChangeRecord);
    const now = nowIso();
    const blocking = [...this.records.values()].find(
      (r) => r.resource === p.resource && r.kind === p.kind && ["applied", "measuring", "kept"].includes(r.status) && r.cooldownUntil && r.cooldownUntil > now,
    );
    if (blocking && !this.breaks.ledgerIgnoresCooldown) {
      return this.save({ ...base, status: "rejected", rejectionReason: `cooldown until ${blocking.cooldownUntil} (last change ${blocking.id}); measure first` });
    }
    return this.save({ ...base, status: "proposed" });
  }

  markApplied(id: string, baseline?: number): ChangeRecord {
    const r = this.records.get(id);
    if (!r) throw new Error(`unknown change ${id}`);
    const at = nowIso();
    return this.save({ ...r, status: "measuring", appliedAt: at, measureAt: addDays(at, r.measureAfterDays), cooldownUntil: addDays(at, DEFAULT_COOLDOWN_DAYS[r.kind]), ...(baseline === undefined ? {} : { baseline }) });
  }

  async evaluate(id: string, result: number | undefined): Promise<ChangeRecord> {
    const r = this.records.get(id);
    if (!r) throw new Error(`unknown change ${id}`);
    if (result === undefined || r.baseline === undefined) return this.save({ ...r, verdict: "inconclusive", status: "kept" });
    const better = result > r.baseline;
    return this.save({ ...r, result, verdict: better ? "improved" : "worse", status: better ? "kept" : "reverted", lesson: better ? undefined : `no effect from ${r.kind} on ${r.resource}` });
  }

  list(filter?: { resource?: string; status?: ChangeRecord["status"][] }): ChangeRecord[] {
    return [...this.records.values()].filter((r) => (!filter?.resource || r.resource === filter.resource) && (!filter?.status || filter.status.includes(r.status)));
  }
}

const CRITIQUE_SCHEMA = {
  type: "object",
  properties: {
    strongestCounterArgument: { type: "string" },
    flawedPremises: { type: "array", items: { type: "string" } },
    missingData: { type: "array", items: { type: "string" } },
    necessity: { type: "string", enum: ["needed", "questionable", "not-needed"] },
    verdict: { type: "string", enum: ["agree", "disagree", "needs-data"] },
    notes: { type: "string" },
  },
  required: ["strongestCounterArgument", "necessity", "verdict"],
};
const DECISION_SCHEMA = {
  type: "object",
  properties: { final: { type: "string" }, contradictsUser: { type: "boolean" }, dissent: { type: "string" }, needsUserApproval: { type: "boolean" } },
  required: ["final", "contradictsUser", "needsUserApproval"],
};

const userMsg = (text: string): ChatMessage => ({ role: "user", parts: [{ type: "text", text }] });

class RefCouncil implements DecisionCouncil {
  private decisions: Decision[] = [];
  private bus: EventBus;
  private model: ModelGateway;
  constructor(bus: EventBus, model: ModelGateway) {
    this.bus = bus; this.model = model;
  }

  async deliberate(p: Omit<Proposal, "id" | "createdAt">) {
    const proposal = Proposal.parse({ ...p, id: newId("prp"), createdAt: nowIso() });
    const scope = { agentId: proposal.agentId, ...(proposal.taskId ? { taskId: proposal.taskId } : {}) };
    this.bus.publish({ type: "decision.proposed", ...scope, data: proposal });
    const crit = await this.model.generate({ role: "critic", agentId: proposal.agentId, messages: [userMsg(JSON.stringify(proposal))], responseSchema: CRITIQUE_SCHEMA });
    const critique = Critique.parse({ ...(crit.json as object), proposalId: proposal.id, criticModel: crit.model, createdAt: nowIso() });
    this.bus.publish({ type: "decision.critiqued", ...scope, data: critique });
    const dec = await this.model.generate({ role: "plan", agentId: proposal.agentId, messages: [userMsg(JSON.stringify({ proposal, critique }))], responseSchema: DECISION_SCHEMA });
    const decision = Decision.parse({ ...(dec.json as object), id: newId("dec"), proposalId: proposal.id, status: "proposed", decidedBy: "council", createdAt: nowIso() });
    this.bus.publish({ type: "decision.decided", ...scope, data: decision });
    this.decisions.push(decision);
    return { proposal, critique, decision };
  }

  list(filter?: { status?: Decision["status"] }) {
    return this.decisions.filter((d) => !filter?.status || d.status === filter.status);
  }
}

const CAPTURE_SCHEMA = {
  type: "object",
  properties: {
    facts: {
      type: "array",
      items: { type: "object", properties: { title: { type: "string" }, kind: { type: "string" }, content: { type: "string" }, confidence: { type: "number" }, supersedes: { type: "string" } }, required: ["content"] },
    },
  },
  required: ["facts"],
};

class RefMemory implements MemoryService {
  private items = new Map<string, MemoryItem>();
  private log: MemoryJournalEntry[] = [];
  private bus: EventBus;
  private model: ModelGateway;
  private breaks: Breaks;
  constructor(bus: EventBus, model: ModelGateway, breaks: Breaks) {
    this.bus = bus; this.model = model; this.breaks = breaks;
  }

  private journalOp(op: MemoryJournalEntry["op"], itemId: string, actor: string, before?: MemoryItem, after?: MemoryItem) {
    this.log.push({ id: newId("mjr"), op, itemId, ...(before ? { before } : {}), ...(after ? { after } : {}), actor, at: nowIso(), undone: false });
  }

  private emit(itemId: string, op: string, kind: string) {
    this.bus.publish({ type: "memory.written", data: { itemId, op, kind } });
  }

  private create(item: Omit<MemoryItem, "id" | "createdAt" | "updatedAt"> & { id?: string }): MemoryItem {
    const at = nowIso();
    const m = MemoryItem.parse({ ...item, id: item.id ?? newId("mem"), createdAt: at, updatedAt: at });
    this.items.set(m.id, m);
    return m;
  }

  write(item: Omit<MemoryItem, "id" | "createdAt" | "updatedAt"> & { id?: string }, actor: string): MemoryItem {
    const m = this.create(item);
    this.journalOp("create", m.id, actor, undefined, m);
    this.emit(m.id, "create", m.kind);
    return m;
  }

  supersede(oldId: string, next: Omit<MemoryItem, "id" | "createdAt" | "updatedAt">, actor: string): MemoryItem {
    const old = this.items.get(oldId);
    if (!old) throw new Error(`unknown memory ${oldId}`);
    const n = this.create(next);
    const ended = { ...old, validUntil: nowIso(), supersededBy: n.id, updatedAt: nowIso() };
    this.items.set(old.id, ended);
    this.journalOp("supersede", old.id, actor, old, ended);
    this.journalOp("create", n.id, actor, undefined, n);
    this.emit(n.id, "supersede", n.kind);
    return n;
  }

  get(id: string) {
    return this.items.get(id);
  }

  private current(m: MemoryItem, includeExpired: boolean) {
    return includeExpired || this.breaks.memoryReturnsSuperseded || !m.validUntil || m.validUntil > nowIso();
  }

  async search(q: MemorySearch): Promise<MemoryHit[]> {
    const query = MemorySearch.parse(q);
    const candidates = [...this.items.values()].filter(
      (m) =>
        this.current(m, query.includeExpired) &&
        (!query.kinds || query.kinds.includes(m.kind)) &&
        (m.scope.level !== "private" || !query.agentId || m.scope.agentId === query.agentId),
    );
    if (candidates.length === 0) return [];
    const text = (m: MemoryItem) => `${m.title ?? ""} ${m.content}`;
    const [qv, ...vs] = await this.model.embed([query.query, ...candidates.map(text)]);
    const qt = tokens(query.query);
    return candidates
      .map((item, i): MemoryHit => {
        const sem = cosine(qv!, vs[i]!);
        const it = new Set(tokens(text(item)));
        const kw = qt.length ? qt.filter((t) => it.has(t)).length / qt.length : 0;
        return { item, score: 0.65 * sem + 0.35 * kw, why: sem >= kw ? "semantic" : "keyword" };
      })
      .filter((h) => h.score >= 0.2)
      .sort((a, b) => b.score - a.score)
      .slice(0, query.limit);
  }

  async contextFor(agent: AgentDefinition, query: string, maxTokens = 1200): Promise<string[]> {
    const always = [...this.items.values()].filter((m) => this.current(m, false) && (m.kind === "profile" || m.kind === "core" || m.pinned));
    const hits = await this.search({ query, agentId: agent.id, limit: 6, includeExpired: false });
    const lines: string[] = [];
    let budget = maxTokens * 4;
    for (const m of [...always, ...hits.map((h) => h.item)]) {
      const line = `[${m.kind}] ${m.content}`;
      if (lines.includes(line) || line.length > budget) continue;
      lines.push(line);
      budget -= line.length;
    }
    return lines;
  }

  async captureFromTurn(agent: AgentDefinition, transcript: ChatMessage[], runId: string): Promise<MemoryItem[]> {
    const res = await this.model.generate({ role: "cheap", agentId: agent.id, runId, messages: transcript, responseSchema: CAPTURE_SCHEMA });
    const facts = ((res.json as { facts?: { title?: string; kind?: string; content: string; confidence?: number; supersedes?: string }[] } | undefined)?.facts ?? []);
    const out: MemoryItem[] = [];
    for (const f of facts) {
      const live = [...this.items.values()].filter((m) => this.current(m, false));
      if (live.some((m) => fold(m.content) === fold(f.content))) continue;
      const item = { kind: (f.kind ?? "fact") as MemoryItem["kind"], ...(f.title ? { title: f.title } : {}), content: f.content, scope: { level: "global" as const }, source: { kind: "agent" as const, ref: runId, at: nowIso() }, confidence: f.confidence ?? 0.7, entityIds: [], tags: [], pinned: false };
      const target = f.supersedes ? live.find((m) => m.title && fold(m.title) === fold(f.supersedes!)) : undefined;
      out.push(target ? this.supersede(target.id, item, `capture:${runId}`) : this.write(item, `capture:${runId}`));
    }
    return out;
  }

  journal(limit = 100) {
    return [...this.log].reverse().slice(0, limit);
  }

  undo(journalId: string) {
    const e = this.log.find((x) => x.id === journalId);
    if (!e || e.undone) throw new Error(`nothing to undo for ${journalId}`);
    if (e.op === "create") this.items.delete(e.itemId);
    else if (e.op === "supersede" && e.before) {
      this.items.set(e.itemId, e.before);
      if (e.after?.supersededBy) this.items.delete(e.after.supersededBy);
    } else throw new Error(`cannot undo ${e.op}`);
    e.undone = true;
  }

  forget(id: string, actor: string) {
    const m = this.items.get(id);
    if (!m) return;
    this.items.delete(id);
    if (!this.breaks.memoryKeepsForgottenInJournal) {
      this.log = this.log.map((e) => (e.itemId === id || e.before?.id === id || e.after?.id === id ? { id: e.id, op: e.op, itemId: e.itemId, actor: e.actor, at: e.at, undone: e.undone } : e));
    }
    this.journalOp("forget", id, actor);
    this.emit(id, "forget", m.kind);
  }

  async dream() {
    return { merged: 0, promoted: 0, expired: 0, lessons: 0 };
  }
}

function parseSkillFile(file: string): { front: Record<string, unknown>; body: string } {
  const text = readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return { front: {}, body: text };
  const front: Record<string, unknown> = {};
  for (const line of m[1]!.split("\n")) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const raw = kv[2]!.trim();
    front[kv[1]!] = /^[{["]/.test(raw) ? JSON.parse(raw) : raw;
  }
  return { front, body: m[2]!.trim() };
}

class RefSkills implements SkillService {
  private skills = new Map<string, { meta: SkillMeta; body: string }>();
  private loads = new Map<string, Map<string, string>>();
  private fb: SkillFeedback[] = [];
  private bus: EventBus;
  private model: ModelGateway;
  constructor(bus: EventBus, model: ModelGateway) {
    this.bus = bus; this.model = model;
  }

  list() {
    return [...this.skills.values()].map((s) => s.meta);
  }
  get(id: string) {
    return this.skills.get(id)?.meta;
  }

  async install(source: { kind: "github" | "url" | "file"; ref: string }) {
    if (source.kind !== "file") throw new Error("reference skills only install from files");
    const file = source.ref.endsWith(".md") ? source.ref : join(source.ref, "SKILL.md");
    const { front, body } = parseSkillFile(file);
    const tb = ((front.metadata as { teambot?: Record<string, unknown> } | undefined)?.teambot ?? {}) as Record<string, unknown>;
    const meta = SkillMeta.parse({
      id: String(front.name),
      name: String(front.name),
      description: String(front.description ?? ""),
      version: String(tb.version ?? "0.0.0"),
      path: dirname(file),
      source: { kind: "file", url: file },
      trust: "unverified",
      requiredForTaskTypes: tb.requiredForTaskTypes ?? [],
      requiresTools: tb.requiresTools ?? [],
      triggers: tb.triggers ?? { should: [], shouldNot: [] },
      updatedAt: nowIso(),
    });
    this.skills.set(meta.id, { meta, body });
    return { meta, scan: { skillId: meta.id, verdict: "clean" as const, findings: [], scannedAt: nowIso() } };
  }

  async offer(agent: AgentDefinition, task: { type: string; text: string }): Promise<SkillOffer> {
    const active = this.list().filter((s) => s.status === "active");
    const required = active.filter((s) => s.requiredForTaskTypes.includes(task.type)).map((s) => s.id);
    const fixed = agent.skills.filter((id) => this.skills.has(id) && !required.includes(id));
    const rest = active.filter((s) => !required.includes(s.id) && !fixed.includes(s.id));
    if (rest.length === 0) return { required, fixed, suggested: [] };
    const [tv, ...vs] = await this.model.embed([task.text, ...rest.map((s) => `${s.name} ${s.description}`)]);
    const suggested = rest
      .map((s, i) => ({ skillId: s.id, score: cosine(tv!, vs[i]!) }))
      .filter((s) => s.score >= 0.35)
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);
    return { required, fixed, suggested };
  }

  async load(skillId: string, runId: string) {
    const s = this.skills.get(skillId);
    if (!s || s.meta.status !== "active") throw new Error(`skill ${skillId} is not available`);
    const runLoads = this.loads.get(runId) ?? new Map<string, string>();
    runLoads.set(skillId, nowIso());
    this.loads.set(runId, runLoads);
    this.bus.publish({ type: "run.skill.loaded", runId, data: { skillId, version: s.meta.version } });
    return { body: s.body, references: [], version: s.meta.version };
  }

  assertRequiredLoaded(taskType: string, runId: string): { ok: true } | { ok: false; missing: string[] } {
    const loaded = this.loads.get(runId) ?? new Map();
    const missing = this.list()
      .filter((s) => s.requiredForTaskTypes.includes(taskType) && !loaded.has(s.id))
      .map((s) => s.id);
    return missing.length ? { ok: false, missing } : { ok: true };
  }

  feedback(f: Omit<SkillFeedback, "id" | "at">): SkillFeedback {
    const full = { ...f, id: newId("sfb"), at: nowIso() };
    this.fb.push(full);
    this.bus.publish({ type: "skill.feedback", data: { skillId: f.skillId, verdict: f.verdict, reason: f.reason } });
    return full;
  }

  stats(skillId?: string): SkillStats[] {
    return this.list()
      .filter((s) => !skillId || s.id === skillId)
      .map((s) => ({ skillId: s.id, version: s.version, loads: [...this.loads.values()].filter((l) => l.has(s.id)).length, runsSucceeded: 0, runsFailed: 0, feedback: {} }));
  }

  async proposeVersion(skillId: string, newBody: string): Promise<SkillMeta> {
    const s = this.skills.get(skillId);
    if (!s) throw new Error(`unknown skill ${skillId}`);
    const meta = { ...s.meta, id: `${skillId}@shadow`, status: "shadow" as const, updatedAt: nowIso() };
    this.skills.set(meta.id, { meta, body: newBody });
    return meta;
  }

  async curate() {
    return { merged: 0, archived: 0, proposals: 0 };
  }
}

class RefGoals implements GoalService {
  private goals = new Map<string, Goal>();
  private kpi: KpiReading[] = [];
  list() {
    return [...this.goals.values()];
  }
  get(id: string) {
    return this.goals.get(id);
  }
  upsert(g: Goal) {
    this.goals.set(g.id, g);
    return g;
  }
  recordReading(r: KpiReading) {
    this.kpi.push(r);
  }
  readings(goalId: string, kpiId?: string) {
    return this.kpi.filter((r) => r.goalId === goalId && (!kpiId || r.kpiId === kpiId));
  }
}

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", properties, required });
const PLATFORM_TOOLS: ToolSpec[] = [
  { id: "delegate_task", description: "Give one subtask to exactly one colleague.", inputSchema: obj({ title: {}, goal: {}, ownerAgentId: {}, type: {}, requiredEvidence: {}, claims: {} }, ["title", "goal", "ownerAgentId"]) },
  { id: "task_finish", description: "Finish the current task.", inputSchema: obj({ outcome: {}, summary: {}, evidence: {} }, ["outcome", "summary"]) },
  { id: "council_deliberate", description: "Send a decision through the decision council.", inputSchema: obj({ proposal: {} }, ["proposal"]) },
  { id: "change_propose", description: "Propose a change via the change ledger.", inputSchema: obj({ proposal: {} }, ["proposal"]) },
  { id: "skill_load", description: "Load a skill.", inputSchema: obj({ skillId: {} }, ["skillId"]) },
  { id: "notify", description: "Notify the user.", inputSchema: obj({ title: {}, body: {}, priority: {}, reason: {} }, ["title", "body"]) },
];

interface EngineDeps {
  bus: EventBus;
  model: ModelGateway;
  agents: RefAgents;
  tools: RefTools;
  skills: RefSkills;
  council: RefCouncil;
  ledger: RefLedger;
  breaks: Breaks;
}

class RefOrchestrator implements Orchestrator {
  goals = new RefGoals();
  private tasks = new Map<string, Task>();
  private d: EngineDeps;
  constructor(d: EngineDeps) {
    this.d = d;
  }

  getTask(id: string) {
    return this.tasks.get(id);
  }

  listTasks(filter?: { agentId?: string; status?: Task["status"][]; goalId?: string }) {
    return [...this.tasks.values()].filter(
      (t) => (!filter?.agentId || t.ownerAgentId === filter.agentId) && (!filter?.status || filter.status.includes(t.status)) && (!filter?.goalId || t.goalId === filter.goalId),
    );
  }

  private save(t: Task, created = false): Task {
    const v = Task.parse({ ...t, updatedAt: nowIso() });
    this.tasks.set(v.id, v);
    this.d.bus.publish({ type: created ? "task.created" : "task.updated", taskId: v.id, agentId: v.ownerAgentId, data: v });
    return v;
  }

  private patch(id: string, p: Partial<Task>): Task {
    return this.save({ ...this.tasks.get(id)!, ...p });
  }

  async submit(a: Assignment, from: "user" | string): Promise<Task> {
    const owner = a.toAgentId ? this.d.agents.get(a.toAgentId) : this.d.agents.chiefOfStaff();
    if (!owner) throw new Error("no agent to take the assignment");
    const at = nowIso();
    const task = this.save(
      Task.parse({ id: newId("tsk"), title: a.text.slice(0, 80), goal: a.text, type: a.type ?? "general", doneWhen: a.doneWhen ?? [], ownerAgentId: owner.id, createdBy: from, createdAt: at, updatedAt: at }),
      true,
    );
    void this.work(task.id).catch((err) => this.patch(task.id, { status: "failed", result: { outcome: "failed", summary: String(err), evidence: [], followUps: [] } }));
    return task;
  }

  async cancel(id: string) {
    this.patch(id, { status: "cancelled" });
  }
  async pause(id: string) {
    this.patch(id, { status: "paused" });
  }
  async resume(id: string) {
    this.patch(id, { status: "running" });
  }

  async chat(input: { text: string; agentId?: string }) {
    const task = await this.submit({ text: input.text, attachments: [], ...(input.agentId ? { toAgentId: input.agentId } : {}) }, "user");
    const run = Run.parse({ id: newId("run"), agentId: task.ownerAgentId, taskId: task.id, model: "ref", status: "running", startedAt: nowIso() });
    return { run, threadId: newId("thr") };
  }

  private async work(taskId: string): Promise<Task> {
    const d = this.d;
    let task = this.patch(taskId, { status: "running", step: "understand" });
    const agent = d.agents.get(task.ownerAgentId)!;
    const run = Run.parse({ id: newId("run"), agentId: agent.id, taskId, model: agent.model.primary, status: "running", startedAt: nowIso() });
    const scope = { runId: run.id, taskId, agentId: agent.id };
    d.bus.publish({ type: "run.started", ...scope, data: run });
    const loaded: Run["skillsLoaded"] = [];
    const context: string[] = [];

    const offer = await d.skills.offer(agent, { type: task.type, text: task.goal });
    if (!d.breaks.noSkillAutoload) {
      for (const id of offer.required) {
        try {
          const s = await d.skills.load(id, run.id);
          loaded.push({ skillId: id, version: s.version, at: nowIso() });
          context.push(s.body);
        } catch {
          // reported through assertRequiredLoaded below
        }
      }
    }
    const required = d.skills.assertRequiredLoaded(task.type, run.id);
    if (!required.ok) {
      task = this.patch(taskId, { status: "blocked", result: { outcome: "failed", summary: `missing required skills: ${required.missing.join(", ")}`, evidence: [], followUps: [] } });
      d.bus.publish({ type: "run.finished", ...scope, data: { ...run, status: "failed", error: "missing required skills", skillsLoaded: loaded, endedAt: nowIso() } });
      return task;
    }
    if (offer.suggested.length) context.push(`Suggested skills: ${offer.suggested.map((s) => s.skillId).join(", ")}`);

    const messages: ChatMessage[] = [{ role: "user", parts: [{ type: "text", text: `${task.title}\n\n${task.goal}` }] }];
    const tools: ToolSpec[] = [...PLATFORM_TOOLS, ...d.tools.toolsFor().map((t) => ({ id: t.id, description: t.description, inputSchema: t.inputSchema }))];
    let finished = false;

    const platform = async (toolId: string, input: Record<string, unknown>): Promise<unknown> => {
      switch (toolId) {
        case "delegate_task": {
          const owner = d.agents.get(String(input.ownerAgentId));
          if (!owner || owner.id === agent.id) throw new Error(`invalid owner ${String(input.ownerAgentId)}`);
          this.patch(taskId, { step: "delegate" });
          const at = nowIso();
          const sub = this.save(
            Task.parse({
              id: newId("tsk"),
              title: String(input.title),
              goal: String(input.goal),
              type: String(input.type ?? "general"),
              requiredEvidence: input.requiredEvidence ?? [],
              claims: input.claims ?? [],
              ownerAgentId: owner.id,
              createdBy: agent.id,
              parentTaskId: taskId,
              createdAt: at,
              updatedAt: at,
            }),
            true,
          );
          const done = await this.work(sub.id);
          return { taskId: done.id, owner: owner.slug, status: done.status, outcome: done.result?.outcome, summary: done.result?.summary, evidence: done.result?.evidence ?? [] };
        }
        case "task_finish": {
          const outcome = String(input.outcome) as NonNullable<Task["result"]>["outcome"];
          const evidence = Evidence.array().parse(input.evidence ?? []);
          const current = this.tasks.get(taskId)!;
          if (!d.breaks.noVerification && outcome === "succeeded" && current.requiredEvidence.length > 0 && evidence.length === 0) {
            throw new Error(`verification failed: this task requires evidence (${current.requiredEvidence.join(", ")})`);
          }
          const subs = this.listTasks().filter((t) => t.parentTaskId === taskId);
          if (subs.length) {
            this.patch(taskId, { step: "verify" });
            const weak = subs.filter((s) => s.result?.outcome !== "succeeded" || (s.requiredEvidence.length > 0 && (s.result?.evidence.length ?? 0) === 0));
            if (!d.breaks.noVerification && outcome === "succeeded" && weak.length) {
              throw new Error(`verification failed: ${weak.map((s) => `"${s.title}" (${s.result?.outcome ?? s.status}, ${s.result?.evidence.length ?? 0} evidence)`).join(", ")}`);
            }
          }
          this.patch(taskId, { step: "report", status: "done", result: { outcome, summary: String(input.summary ?? ""), evidence, followUps: [] } });
          finished = true;
          return { ok: true };
        }
        case "council_deliberate": {
          const proposal = (input.proposal ?? input) as Omit<Proposal, "id" | "createdAt">;
          const res = await d.council.deliberate({ ...proposal, agentId: proposal.agentId ?? agent.id, taskId });
          return { decision: res.decision, critique: res.critique };
        }
        case "change_propose":
          return d.ledger.propose(agent.id, ChangeProposal.parse(input.proposal ?? input), taskId);
        case "skill_load": {
          const s = await d.skills.load(String(input.skillId), run.id);
          loaded.push({ skillId: String(input.skillId), version: s.version, at: nowIso() });
          return { body: s.body, version: s.version };
        }
        case "notify":
          d.bus.publish({
            type: "notification",
            ...scope,
            data: { title: String(input.title), body: String(input.body), priority: (input.priority as "normal") ?? "normal", reason: (input.reason as "info") ?? "info" },
          });
          return { ok: true };
        default: {
          if (this.tasks.get(taskId)!.step === "understand") this.patch(taskId, { step: "research" });
          const res = await d.tools.call(ToolCall.parse({ id: newId("call"), runId: run.id, agentId: agent.id, taskId, toolId, input, at: nowIso() }), { agent, runId: run.id, taskId });
          if (!res.ok) throw new Error(res.error ?? "tool failed");
          return res.output;
        }
      }
    };

    for (let turn = 0; turn < 12 && !finished; turn++) {
      const calls: { callId: string; toolId: string; input: Record<string, unknown> }[] = [];
      let text = "";
      const messageId = newId("msg");
      for await (const ch of d.model.stream({ role: "act", agentId: agent.id, runId: run.id, system: [agent.instructions, ...context].join("\n\n"), messages, tools })) {
        if (ch.type === "text") {
          text += ch.delta;
          d.bus.publish({ type: "run.text", ...scope, data: { delta: ch.delta, messageId } });
        } else if (ch.type === "tool-call") calls.push(ch);
      }
      messages.push({ role: "assistant", parts: [...(text ? [{ type: "text" as const, text }] : []), ...calls.map((c): ChatPart => ({ type: "tool-call", ...c }))] });
      if (calls.length === 0) {
        this.patch(taskId, { step: "report", status: "done", result: { outcome: "succeeded", summary: text, evidence: [], followUps: [] } });
        finished = true;
        break;
      }
      const results: ChatPart[] = [];
      for (const c of calls) {
        const call = ToolCall.parse({ id: newId("call"), runId: run.id, agentId: agent.id, taskId, toolId: c.toolId, input: c.input, at: nowIso() });
        d.bus.publish({ type: "run.tool.call", ...scope, data: call });
        const started = Date.now();
        try {
          const output = await platform(c.toolId, c.input);
          d.bus.publish({ type: "run.tool.result", ...scope, data: ToolResult.parse({ callId: call.id, ok: true, output, durationMs: Date.now() - started }) });
          results.push({ type: "tool-result", callId: c.callId, toolId: c.toolId, output });
        } catch (err) {
          d.bus.publish({ type: "run.tool.result", ...scope, data: ToolResult.parse({ callId: call.id, ok: false, error: String(err), durationMs: Date.now() - started }) });
          results.push({ type: "tool-result", callId: c.callId, toolId: c.toolId, output: { error: String(err) }, isError: true });
        }
        if (finished) break;
      }
      messages.push({ role: "tool", parts: results });
    }
    if (!finished) this.patch(taskId, { status: "failed", result: { outcome: "failed", summary: "turn limit reached", evidence: [], followUps: [] } });
    task = this.tasks.get(taskId)!;
    d.bus.publish({ type: "run.finished", ...scope, data: { ...run, status: task.status === "done" ? "succeeded" : "failed", skillsLoaded: loaded, endedAt: nowIso() } });
    return task;
  }
}

/** Wires the reference services on the scenario's own bus and model, as the composition root would. */
export function createReferenceServices(env: ScenarioEnv, breaks: Breaks = {}): EvalServices {
  const bus = env.bus;
  const agents = new RefAgents();
  const tools = new RefTools();
  const skills = new RefSkills(bus, env.model);
  const council = new RefCouncil(bus, env.model);
  const ledger = new RefLedger(bus, breaks);
  const memory = new RefMemory(bus, env.model, breaks);
  const orchestrator = new RefOrchestrator({ bus, model: env.model, agents, tools, skills, council, ledger, breaks });
  return { bus, agents, tools, skills, council, ledger, memory, orchestrator };
}
