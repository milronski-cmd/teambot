import {
  ChangeLedgerStats,
  ChangeProposal,
  ChangeRecord,
  Critique,
  DEFAULT_COOLDOWN_DAYS,
  Decision,
  newId,
  Proposal,
  type AgentRegistry,
  type Assignment,
  type ChangeLedger,
  type ChangeRejection,
  type DecisionCouncil,
  type DecisionRecord,
  type EventBus,
  type Evidence,
  type MemoryService,
  type ModelGateway,
  type ProposalInput,
  type Task,
} from "@teambot/contracts";
import { z } from "zod";
import { addDays, criticModelFor, iso, isData, provider, userMsg, type RefCtx } from "./common.ts";
import type { RefApprovals } from "./gate.ts";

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

const Necessity = z.object({ necessity: z.enum(["needed", "questionable", "not-needed"]), reason: z.string() });
const NECESSITY_SCHEMA = z.toJSONSchema(Necessity) as Record<string, unknown>;

const NEEDS_APPROVAL = new Set(["money", "reputation", "strategy", "public", "irreversible"]);

export class RefCouncil implements DecisionCouncil {
  private store: DecisionRecord[] = [];
  private bus: EventBus;
  private models: ModelGateway;
  private agents: AgentRegistry;
  private approvals: RefApprovals;
  private ctx: RefCtx;

  constructor(deps: { bus: EventBus; models: ModelGateway; agents: AgentRegistry; approvals: RefApprovals }, ctx: RefCtx) {
    this.bus = deps.bus;
    this.models = deps.models;
    this.agents = deps.agents;
    this.approvals = deps.approvals;
    this.ctx = ctx;
  }

  async deliberate(p: ProposalInput): Promise<DecisionRecord> {
    const proposal = Proposal.parse({ ...p, id: newId("prp"), createdAt: iso(this.ctx) });
    const scope = { agentId: proposal.agentId, ...(proposal.taskId ? { taskId: proposal.taskId } : {}) };
    this.bus.publish({ type: "decision.proposed", ...scope, data: proposal });
    const agent = this.agents.get(proposal.agentId);
    const criticModel = await criticModelFor(this.models, agent);
    const warnings: string[] = [];
    if (agent && provider(criticModel) === provider(agent.model.primary)) warnings.push(`critic ran on the same provider as the agent (${provider(criticModel)})`);
    const res = await this.models.generate({ model: criticModel, agentId: proposal.agentId, messages: [userMsg(JSON.stringify(proposal))], responseSchema: CRITIQUE_SCHEMA });
    const critique = Critique.parse({ flawedPremises: [], missingData: [], notes: "", ...(res.json as object), proposalId: proposal.id, criticModel: res.model, createdAt: iso(this.ctx) });
    this.bus.publish({ type: "decision.critiqued", ...scope, data: critique });

    const hasData = [...proposal.evidence, ...proposal.options.flatMap((o) => o.evidence)].some(isData);
    const needsData = !hasData || critique.verdict === "needs-data";
    const ideas = proposal.options.filter((o) => o.isUserIdea);
    const recommended = proposal.recommendedOptionIndex === undefined ? undefined : proposal.options[proposal.recommendedOptionIndex];
    const contradictsUser = ideas.length > 0 && (recommended ? !recommended.isUserIdea : true);
    const needsUserApproval = !needsData && NEEDS_APPROVAL.has(proposal.kind);
    const id = newId("dec");
    const approval = needsUserApproval
      ? this.approvals.request({ agentId: proposal.agentId, ...(proposal.taskId ? { taskId: proposal.taskId } : {}), kind: "decision", title: proposal.question, explanation: proposal.recommendation, payload: { decisionId: id } })
      : undefined;
    const decision = Decision.parse({
      id,
      proposalId: proposal.id,
      final: proposal.recommendation,
      contradictsUser,
      ...(critique.verdict === "disagree" ? { dissent: critique.strongestCounterArgument } : {}),
      warnings,
      needsUserApproval,
      ...(approval ? { approvalId: approval.id } : {}),
      status: needsData ? "needs-data" : "proposed",
      decidedBy: "council",
      createdAt: iso(this.ctx),
    });
    this.bus.publish({ type: "decision.decided", ...scope, data: decision });
    const record = { decision, proposal, critique };
    this.store.push(record);
    return record;
  }

  list(filter?: { status?: Decision["status"] }): Decision[] {
    return this.store.map((r) => r.decision).filter((d) => !filter?.status || d.status === filter.status);
  }

  records(filter?: { status?: Decision["status"][]; limit?: number }): DecisionRecord[] {
    return this.store.filter((r) => !filter?.status || filter.status.includes(r.decision.status)).slice(-(filter?.limit ?? 100)).reverse();
  }
}

const LOWER_IS_BETTER = /(position|rank|bounce|cost|cpc|cpa|spend|error|churn)/i;
const MIN_EFFECT = 0.05;

export interface LedgerDeps {
  bus: EventBus;
  models: ModelGateway;
  agents: AgentRegistry;
  memory?: MemoryService;
  createTask: (a: Assignment, from: string) => Promise<Task>;
}

export class RefLedger implements ChangeLedger {
  private store = new Map<string, ChangeRecord>();
  private d: LedgerDeps;
  private ctx: RefCtx;

  constructor(d: LedgerDeps, ctx: RefCtx) {
    this.d = d;
    this.ctx = ctx;
  }

  private save(r: ChangeRecord): ChangeRecord {
    const v = ChangeRecord.parse(r);
    this.store.set(v.id, v);
    this.d.bus.publish({ type: "change.recorded", agentId: v.agentId, ...(v.taskId ? { taskId: v.taskId } : {}), data: v });
    return v;
  }

  private reject(base: Record<string, unknown>, p: unknown, code: ChangeRejection, reason: string, necessity?: ChangeRecord["necessity"]): ChangeRecord {
    const raw = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
    return this.save({
      resource: "unknown",
      kind: "other",
      problem: "",
      expectedEffect: "",
      metric: "",
      measureAfterDays: 1,
      rollbackPlan: "",
      ...raw,
      evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
      ...base,
      status: "rejected",
      rejectionCode: code,
      rejectionReason: reason,
      ...(necessity ? { necessity } : {}),
    } as ChangeRecord);
  }

  async propose(agentId: string, p: ChangeProposal, taskId?: string): Promise<ChangeRecord> {
    const now = iso(this.ctx);
    const base = { id: newId("chg"), agentId, ...(taskId ? { taskId } : {}), createdAt: now };
    const parsed = ChangeProposal.safeParse(p);
    if (!parsed.success) {
      const evidence = (p as Partial<ChangeProposal> | undefined)?.evidence;
      return Array.isArray(evidence) && evidence.length > 0 ? this.reject(base, p, "invalid", parsed.error.message) : this.reject(base, p, "missing-evidence", "no evidence");
    }
    const proposal = parsed.data;
    if (!proposal.evidence.some(isData)) return this.reject(base, proposal, "missing-evidence", "no evidence from a data source");

    const last = this.list({ resource: proposal.resource, status: ["applied", "measuring", "kept"] })
      .filter((r) => r.kind === proposal.kind && r.appliedAt)
      .sort((a, b) => b.appliedAt!.localeCompare(a.appliedAt!))[0];
    if (last?.cooldownUntil && now < last.cooldownUntil && !this.ctx.breaks.ledgerIgnoresCooldown) {
      const newData = proposal.evidence.some((e) => e.source.kind !== "agent" && e.source.kind !== "user" && e.source.at > last.appliedAt! && e.source.at <= now);
      if (!newData) return this.reject(base, proposal, "cooldown", `cooldown until ${last.cooldownUntil} (last change ${last.id}); measure first`);
    }

    const agent = this.d.agents.get(agentId);
    let necessity: ChangeRecord["necessity"];
    try {
      const res = await this.d.models.generate({
        model: await criticModelFor(this.d.models, agent),
        agentId,
        messages: [userMsg(JSON.stringify({ today: now.slice(0, 10), change: proposal, history: this.list({ resource: proposal.resource }) }))],
        responseSchema: NECESSITY_SCHEMA,
      });
      const v = Necessity.parse(res.json);
      necessity = v.necessity;
      if (v.necessity === "not-needed") return this.reject(base, proposal, "not-needed", v.reason, necessity);
    } catch (err) {
      this.d.bus.publish({ type: "system", agentId, data: { level: "warn", message: `necessity check failed: ${String(err)}` } });
    }
    return this.save({ ...proposal, ...base, status: "proposed", ...(necessity ? { necessity } : {}) });
  }

  get(id: string): ChangeRecord | undefined {
    return this.store.get(id);
  }

  authorize(id: string, by: { agentId: string; taskId?: string }): { ok: true; record: ChangeRecord } | { ok: false; reason: string } {
    const r = this.store.get(id);
    if (!r) return { ok: false, reason: `unknown change ${id}` };
    if (r.agentId !== by.agentId) return { ok: false, reason: "only the proposing agent may carry out this change" };
    const later = this.list({ resource: r.resource }).some((x) => x.id !== r.id && x.kind === r.kind && !!x.appliedAt && x.appliedAt > r.createdAt);
    if (later) return { ok: false, reason: "another change of this resource was applied after this proposal" };
    if (r.status === "proposed") return { ok: true, record: r };
    if ((r.status === "applied" || r.status === "measuring") && r.taskId && r.taskId === by.taskId) return { ok: true, record: r };
    return { ok: false, reason: `change ${id} is ${r.status}` };
  }

  markApplied(id: string, baseline?: number): ChangeRecord {
    const r = this.store.get(id);
    if (!r) throw new Error(`unknown change ${id}`);
    if (r.status === "applied" || r.status === "measuring") return r;
    if (r.status !== "proposed") throw new Error(`change ${id} is ${r.status}`);
    const at = iso(this.ctx);
    return this.save({
      ...r,
      status: "measuring",
      appliedAt: at,
      measureAt: addDays(at, r.measureAfterDays),
      cooldownUntil: addDays(at, DEFAULT_COOLDOWN_DAYS[r.kind]),
      ...(baseline === undefined ? {} : { baseline }),
    });
  }

  async evaluate(id: string, result: number | undefined, opts?: { baseline?: number; evidence?: Evidence[] }): Promise<ChangeRecord> {
    const r = this.store.get(id);
    if (!r) throw new Error(`unknown change ${id}`);
    if (r.status === "kept" || r.status === "reverted") return r;
    if (r.status !== "applied" && r.status !== "measuring") throw new Error(`change ${id} is ${r.status}; only applied changes can be evaluated`);
    const baseline = opts?.baseline ?? r.baseline;
    const direction = r.metricDirection ?? (LOWER_IS_BETTER.test(r.metric) ? "down" : "up");
    let verdict: NonNullable<ChangeRecord["verdict"]> = "inconclusive";
    if (baseline !== undefined && result !== undefined) {
      const gain = direction === "up" ? result - baseline : baseline - result;
      const rel = baseline === 0 ? Math.sign(gain) : gain / Math.abs(baseline);
      verdict = rel >= MIN_EFFECT ? "improved" : rel <= -MIN_EFFECT ? "worse" : "no-effect";
    }
    const revert = verdict === "worse" || verdict === "no-effect";
    const lesson = `${r.kind} on ${r.resource}: ${verdict} (${r.metric} ${baseline ?? "?"} -> ${result ?? "?"})`;
    const rollback = revert
      ? await this.d.createTask({ text: `Roll back change ${r.id} on ${r.resource}: ${r.rollbackPlan}`, toAgentId: r.agentId, type: "change-rollback", priority: "high", attachments: [] }, r.agentId)
      : undefined;
    this.d.memory?.write({ kind: "lesson", content: lesson, scope: { level: "global" }, source: { kind: "system", ref: r.id, at: iso(this.ctx) }, confidence: verdict === "inconclusive" ? 0.3 : 0.8 }, "system:council");
    const next = this.save({
      ...r,
      status: revert ? "reverted" : "kept",
      verdict,
      lesson,
      measuredAt: iso(this.ctx),
      ...(baseline === undefined ? {} : { baseline }),
      ...(result === undefined ? {} : { result }),
      ...(rollback ? { rollbackTaskId: rollback.id } : {}),
    });
    this.d.bus.publish({ type: "change.measured", agentId: next.agentId, ...(next.taskId ? { taskId: next.taskId } : {}), data: next });
    return next;
  }

  list(filter?: { resource?: string; status?: ChangeRecord["status"][]; agentId?: string }): ChangeRecord[] {
    return [...this.store.values()].filter(
      (r) => (!filter?.resource || r.resource === filter.resource) && (!filter?.status || filter.status.includes(r.status)) && (!filter?.agentId || r.agentId === filter.agentId),
    );
  }

  stats(filter?: { agentId?: string; since?: string }): ChangeLedgerStats {
    const rs = this.list(filter?.agentId ? { agentId: filter.agentId } : undefined).filter((r) => !filter?.since || r.createdAt >= filter.since);
    const rejectedBy: Partial<Record<ChangeRejection, number>> = {};
    const verdicts: Partial<Record<NonNullable<ChangeRecord["verdict"]>, number>> = {};
    for (const r of rs) {
      if (r.rejectionCode) rejectedBy[r.rejectionCode] = (rejectedBy[r.rejectionCode] ?? 0) + 1;
      if (r.verdict) verdicts[r.verdict] = (verdicts[r.verdict] ?? 0) + 1;
    }
    const busy = (rejectedBy["not-needed"] ?? 0) + (rejectedBy.cooldown ?? 0) + (verdicts["no-effect"] ?? 0);
    return ChangeLedgerStats.parse({
      proposed: rs.length,
      rejected: rs.filter((r) => r.status === "rejected").length,
      rejectedBy,
      applied: rs.filter((r) => !!r.appliedAt).length,
      kept: rs.filter((r) => r.status === "kept").length,
      reverted: rs.filter((r) => r.status === "reverted").length,
      verdicts,
      busyRate: rs.length ? busy / rs.length : null,
    });
  }
}
