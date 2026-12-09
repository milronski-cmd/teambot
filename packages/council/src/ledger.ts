import {
  ChangeProposal,
  ChangeRecord,
  DEFAULT_COOLDOWN_DAYS,
  JOB_KIND,
  normalizeResourceKey,
  ServiceError,
  actor,
  newId,
  nowIso,
  systemClock,
  type AgentDefinition,
  type AgentRegistry,
  type ChangeKind,
  type ChangeLedger,
  type ChangeLedgerStats,
  type ChangeRejection,
  type Clock,
  type EventBus,
  type Evidence,
  type Locale,
  type MemoryService,
  type ModelGateway,
  type ModelRef,
  type Orchestrator,
  type Scheduler,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { z } from "zod";
import type { DecisionCouncilService } from "./council.ts";
import { criticCandidates, hasData, proposerModels, runCritic } from "./critic.ts";
import { t, type MessageKey } from "./i18n.ts";
import { createPromptLoader } from "./prompts.ts";
import { listLimit, migrate } from "./schema.ts";

export type Necessity = NonNullable<ChangeRecord["necessity"]>;
export type MetricDirection = NonNullable<ChangeProposal["metricDirection"]>;
export type Verdict = NonNullable<ChangeRecord["verdict"]>;

export type NecessityCheck = (input: {
  agentId: string;
  proposal: ChangeProposal;
  /** Earlier changes on the same resource, newest first. */
  history: ChangeRecord[];
}) => Promise<{ necessity: Necessity; reason: string; model?: string; warning?: string }>;

/** Reads the change's metric at or after measureAt; undefined when there is no reading yet. */
export type MeasureHook = (record: ChangeRecord) => Promise<number | undefined>;

interface ChangeLedgerBaseDeps {
  db: Db;
  events: EventBus;
  /** Creates the rollback task on revert and the measurement task when the measure hook has no value. Wire to Orchestrator.submit. */
  createTask: Orchestrator["submit"];
  /** markApplied enqueues a JOB_KIND.changeMeasure job at measureAt and the ledger handles it. Without it nothing measures. */
  scheduler?: Pick<Scheduler, "enqueue" | "registerHandler">;
  /** Lessons are stored as memory items of kind "lesson". */
  memory?: Pick<MemoryService, "write">;
  /** The proposer's models (critic independence), criticModel, team, and language for the reasons only the agent reads. */
  agents?: Pick<AgentRegistry, "get">;
  measure?: MeasureHook;
  /**
   * Council decisions: a decisionId on a proposal must name an approved decision, kinds in decisionRequiredFor need
   * one, and applying the change marks the decision executed.
   */
  decisions?: Pick<DecisionCouncilService, "get" | "markExecuted">;
  /** Change kinds that need an approved council decision when `decisions` is wired. Default pricing and site-structure. */
  decisionRequiredFor?: ChangeKind[];
  criticModels?: ModelRef[];
  cooldownDays?: Partial<Record<ChangeKind, number>>;
  /** Relative change of the metric below which a change counts as "no-effect". Default 0.05 (5 %). */
  minRelativeEffect?: number;
  promptsDir?: string;
  /**
   * Settings.locale, read when the text is written: the language of rejection reasons, lessons, warnings and the rollback and measure tasks. The person reads these, so they follow
   * the dashboard's language, not the agent's (CONTRACT-DECISIONS section 16). Default "nl".
   */
  locale?: () => Locale;
  now?: Clock;
}

/** Every proposal gets a necessity check: by a critic model (models) or by an injected check. */
export type ChangeLedgerDeps = ChangeLedgerBaseDeps &
  (
    | { models: Pick<ModelGateway, "generate" | "resolve">; necessityCheck?: NecessityCheck }
    | { models?: Pick<ModelGateway, "generate" | "resolve">; necessityCheck: NecessityCheck }
  );

export interface ChangeLedgerService extends ChangeLedger {
  /** Newest first; limit defaults to 100 (max 1000). */
  list(filter?: { resource?: string; status?: ChangeRecord["status"][]; agentId?: string; limit?: number }): ChangeRecord[];
  /** The change-measure task created for this change: the only task in which its owner may call change_evaluate. */
  measureTask(id: string): string | undefined;
}

export const MEASURE_QUEUE = "council";
export const DEFAULT_DECISION_REQUIRED_FOR: readonly ChangeKind[] = ["pricing", "site-structure"];

const NecessityOutput = z.object({
  necessity: z.enum(["needed", "questionable", "not-needed"]),
  reason: z.string(),
});
const NECESSITY_JSON_SCHEMA = z.toJSONSchema(NecessityOutput, { io: "input" }) as Record<string, unknown>;

const PROPOSAL_FIELDS = Object.keys(ChangeProposal.shape);

const LOWER_IS_BETTER =
  /(position|rank|bounce|cost|cpc|cpa|cpl|cpm|spend|latency|load.?time|lcp|cls|inp|ttfb|error|fail|churn|unsubscrib|complaint|refund|exit)/i;

/** Fallback when a proposal has no metricDirection: guessed from the metric name. */
export function defaultMetricDirection(metric: string): MetricDirection {
  return LOWER_IS_BETTER.test(metric) ? "down" : "up";
}

export function judgeEffect(baseline: number | undefined, result: number | undefined, direction: MetricDirection, minRelativeEffect: number): Verdict {
  if (baseline === undefined || result === undefined || !Number.isFinite(baseline) || !Number.isFinite(result)) {
    return "inconclusive";
  }
  const gain = direction === "up" ? result - baseline : baseline - result;
  const relative = baseline === 0 ? Math.sign(gain) : gain / Math.abs(baseline);
  if (relative >= minRelativeEffect) return "improved";
  if (relative <= -minRelativeEffect) return "worse";
  return "no-effect";
}

interface JsonRow {
  json: string;
}

interface StatsRow {
  status: ChangeRecord["status"];
  rejection_code: ChangeRejection | null;
  verdict: Verdict | null;
  n: number;
}

const addDays = (d: Date, days: number): string => new Date(d.getTime() + days * 86_400_000).toISOString();

/** NaN and Infinity serialise to null in JSON and would corrupt the stored record. */
const finite = (n: number | undefined): number | undefined => (typeof n === "number" && Number.isFinite(n) ? n : undefined);

const issuesOf = (err: z.ZodError): string => err.issues.map((i) => `${i.path.join(".") || "proposal"}: ${i.message}`).join("; ");

const APPLIED: readonly ChangeRecord["status"][] = ["applied", "measuring", "kept", "reverted"];

export function createChangeLedger(deps: ChangeLedgerDeps): ChangeLedgerService {
  migrate(deps.db);
  const clock = deps.now ?? systemClock;
  const prompt = createPromptLoader(deps.promptsDir);
  const minEffect = deps.minRelativeEffect ?? 0.05;
  const decisionKinds = new Set<ChangeKind>(deps.decisionRequiredFor ?? DEFAULT_DECISION_REQUIRED_FOR);
  const cooldownDays = (kind: ChangeKind): number => deps.cooldownDays?.[kind] ?? DEFAULT_COOLDOWN_DAYS[kind] ?? 14;
  const evaluations = new Map<string, Promise<ChangeRecord>>();
  normalizeStoredResources();

  const agentOf = (id: string): AgentDefinition | undefined => deps.agents?.get(id);
  /** Text the person reads. */
  const personLocale = (): Locale => deps.locale?.() ?? "nl";
  /** Text only the agent reads (authorize refusals). */
  const agentLocale = (id: string): Locale => agentOf(id)?.language ?? "nl";

  const warn = (agentId: string, taskId: string | undefined, message: string): void => {
    deps.events.publish({ type: "system", agentId, taskId, data: { level: "warn", message } });
  };

  const get = (id: string): ChangeRecord | undefined => {
    const r = deps.db.get<JsonRow>("SELECT json FROM change_records WHERE id = ?", [id]);
    return r ? (JSON.parse(r.json) as ChangeRecord) : undefined;
  };

  /** One logical clock for creation and application order (see migration v2). */
  const nextSeq = (): number => {
    const r = deps.db.get<{ s: number | null }>(
      "SELECT MAX(s) AS s FROM (SELECT MAX(created_seq) AS s FROM change_records UNION ALL SELECT MAX(applied_seq) AS s FROM change_records)",
    );
    return (r?.s ?? 0) + 1;
  };

  const insert = (input: ChangeRecord): ChangeRecord => {
    const r = ChangeRecord.parse(input);
    deps.db.tx(() => {
      deps.db.run(
        `INSERT INTO change_records (id, agent_id, resource, kind, status, rejection_code, necessity, verdict, created_seq, json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [r.id, r.agentId, r.resource, r.kind, r.status, r.rejectionCode ?? null, r.necessity ?? null, r.verdict ?? null, nextSeq(), JSON.stringify(r), r.createdAt, nowIso(clock)],
      );
      deps.events.publish({ type: "change.recorded", agentId: r.agentId, taskId: r.taskId, data: r });
    });
    return r;
  };

  const save = (
    input: ChangeRecord,
    extra: { appliedSeq?: number; measureJobId?: string; lessonMemoryId?: string } = {},
    measured = false,
  ): ChangeRecord => {
    const r = ChangeRecord.parse(input);
    deps.db.tx(() => {
      deps.db.run(
        `UPDATE change_records SET status = ?, necessity = ?, verdict = ?, applied_at = ?, cooldown_until = ?, rollback_task_id = ?,
           json = ?, updated_at = ?, applied_seq = COALESCE(?, applied_seq), measure_job_id = COALESCE(?, measure_job_id),
           lesson_memory_id = COALESCE(?, lesson_memory_id)
         WHERE id = ?`,
        [
          r.status,
          r.necessity ?? null,
          r.verdict ?? null,
          r.appliedAt ?? null,
          r.cooldownUntil ?? null,
          r.rollbackTaskId ?? null,
          JSON.stringify(r),
          nowIso(clock),
          extra.appliedSeq ?? null,
          extra.measureJobId ?? null,
          extra.lessonMemoryId ?? null,
          r.id,
        ],
      );
      deps.events.publish({ type: "change.recorded", agentId: r.agentId, taskId: r.taskId, data: r });
      if (measured) deps.events.publish({ type: "change.measured", agentId: r.agentId, taskId: r.taskId, data: r });
    });
    return r;
  };

  /** Records from before keys were normalized get the normalized key, so cooldowns and history find them. */
  function normalizeStoredResources(): void {
    const rows = deps.db.all<{ id: string; resource: string }>("SELECT id, resource FROM change_records");
    const stale = rows.flatMap((r) => {
      const key = normalizeResourceKey(r.resource);
      return key === r.resource ? [] : [{ id: r.id, key }];
    });
    if (stale.length === 0) return;
    deps.db.tx(() => {
      for (const { id, key } of stale) deps.db.run("UPDATE change_records SET resource = ?, json = json_set(json, '$.resource', ?) WHERE id = ?", [key, key, id]);
    });
  }

  const history = (resource: string): ChangeRecord[] =>
    deps.db
      .all<JsonRow>("SELECT json FROM change_records WHERE resource = ? ORDER BY created_at DESC, rowid DESC LIMIT 10", [resource])
      .map((r) => JSON.parse(r.json) as ChangeRecord);

  const lastApplied = (resource: string, kind: ChangeKind): ChangeRecord | undefined => {
    const r = deps.db.get<JsonRow>(
      "SELECT json FROM change_records WHERE resource = ? AND kind = ? AND applied_at IS NOT NULL ORDER BY applied_at DESC LIMIT 1",
      [resource, kind],
    );
    return r ? (JSON.parse(r.json) as ChangeRecord) : undefined;
  };

  const measureTask = (id: string): string | undefined =>
    deps.db.get<{ measure_task_id: string | null }>("SELECT measure_task_id FROM change_records WHERE id = ?", [id])?.measure_task_id ?? undefined;

  const modelNecessityCheck = (models: Pick<ModelGateway, "generate" | "resolve">): NecessityCheck =>
    async ({ agentId, proposal, history: past }) => {
      const agent = agentOf(agentId);
      const locale = personLocale();
      const proposer = await proposerModels(models, agent);
      const candidates = await criticCandidates(models, agent, deps.criticModels);
      if (candidates.length === 0) throw new Error("no critic model configured");
      const run = await runCritic({
        models,
        candidates,
        proposer,
        schema: NecessityOutput,
        jsonSchema: NECESSITY_JSON_SCHEMA,
        system: prompt("change-necessity.system", { language: t(locale, "prompt.language") }),
        user: prompt("change-necessity.user", {
          today: nowIso(clock).slice(0, 10),
          change: JSON.stringify(proposal, null, 2),
          history: JSON.stringify(
            past.map(({ id, kind, status, problem, verdict, lesson, appliedAt, rejectionReason, baseline, result }) => ({
              id,
              kind,
              status,
              problem,
              appliedAt,
              baseline,
              result,
              verdict,
              lesson,
              rejectionReason,
            })),
            null,
            2,
          ),
        }),
        agentId,
      });
      if (!run.ok) throw new Error(run.errors.join(" | ") || "critic failed");
      const warning = !proposer.primary
        ? t(locale, "change.necessityProposerUnknown", { resource: proposal.resource })
        : run.independent
          ? undefined
          : t(locale, "change.necessitySameProvider", { resource: proposal.resource, critic: run.model, proposer: proposer.primary });
      return { ...run.value, model: run.model, ...(warning ? { warning } : {}) };
    };
  const necessityCheck = deps.necessityCheck ?? (deps.models ? modelNecessityCheck(deps.models) : undefined);
  if (!necessityCheck) throw new Error("createChangeLedger needs models or a necessityCheck");

  /** Reason to refuse the proposal for a missing or unapproved council decision; undefined when it may go on. */
  const decisionProblem = (proposal: ChangeProposal, locale: Locale): string | undefined => {
    if (!deps.decisions) return undefined;
    if (!proposal.decisionId) {
      return decisionKinds.has(proposal.kind) ? t(locale, "change.decisionRequired", { kind: proposal.kind }) : undefined;
    }
    const decision = deps.decisions.get(proposal.decisionId)?.decision;
    if (!decision) return t(locale, "change.decisionUnknown", { decisionId: proposal.decisionId });
    if (decision.status !== "approved" && decision.status !== "executed") {
      return t(locale, "change.decisionNotApproved", { decisionId: proposal.decisionId, status: decision.status });
    }
    return undefined;
  };

  const markDecisionExecuted = (r: ChangeRecord): void => {
    if (!r.decisionId || !deps.decisions) return;
    try {
      deps.decisions.markExecuted(r.decisionId);
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      warn(r.agentId, r.taskId, t(personLocale(), "change.decisionExecuteFailed", { decisionId: r.decisionId, id: r.id, error }));
    }
  };

  async function runEvaluation(id: string, measured: number | undefined, opts: { baseline?: number; evidence?: Evidence[] }): Promise<ChangeRecord> {
    const r = get(id);
    if (!r) throw new ServiceError("change-not-found", 404, `change ${id} not found`);
    if (r.status === "kept" || r.status === "reverted") return r;
    if (r.status !== "applied" && r.status !== "measuring") {
      throw new ServiceError("change-not-applied", 409, `change ${id} is ${r.status}; only applied changes can be evaluated`);
    }
    const locale = personLocale();
    const result = finite(measured);
    const baseline = finite(r.baseline) ?? finite(opts.baseline);
    const verdict = judgeEffect(baseline, result, r.metricDirection ?? defaultMetricDirection(r.metric), minEffect);
    const revert = verdict === "worse" || verdict === "no-effect";
    const unknown = t(locale, "value.unknown");
    const vars = {
      id: r.id,
      resource: r.resource,
      kind: r.kind,
      metric: r.metric,
      problem: r.problem,
      verdict,
      rollbackPlan: r.rollbackPlan,
      baseline: baseline ?? unknown,
      result: result ?? unknown,
    };

    let rollbackTaskId: string | undefined;
    if (revert) {
      const task = await deps.createTask(
        {
          text: t(locale, "change.rollbackTask", vars),
          toAgentId: r.agentId,
          type: "change-rollback",
          priority: "high",
          doneWhen: [t(locale, "change.rollbackDone", vars)],
          attachments: [],
        },
        r.agentId,
      );
      rollbackTaskId = task.id;
    }

    const lessonKey: MessageKey = {
      improved: "lesson.improved",
      "no-effect": "lesson.noEffect",
      worse: "lesson.worse",
      inconclusive: "lesson.inconclusive",
    }[verdict] as MessageKey;
    const lesson = t(locale, lessonKey, vars);

    let lessonMemoryId: string | undefined;
    if (deps.memory) {
      const agent = agentOf(r.agentId);
      try {
        lessonMemoryId = deps.memory.write(
          {
            kind: "lesson",
            scope: agent?.teamId ? { level: "team", teamId: agent.teamId, agentId: r.agentId } : { level: "private", agentId: r.agentId },
            title: t(locale, "lesson.title", vars),
            content: lesson,
            source: { kind: "system", ref: `change:${r.id}`, title: r.metric, at: nowIso(clock) },
            confidence: verdict === "inconclusive" ? 0.3 : verdict === "no-effect" ? 0.6 : 0.8,
            entityIds: [r.resource],
            tags: ["change", r.kind, verdict],
            pinned: false,
          },
          actor.system("council"),
        ).id;
      } catch (err) {
        warn(r.agentId, r.taskId, t(personLocale(), "change.lessonNotStored", { id: r.id, error: err instanceof Error ? err.message : String(err) }));
      }
    }

    const next: ChangeRecord = {
      ...r,
      status: revert ? "reverted" : "kept",
      verdict,
      lesson,
      measuredAt: nowIso(clock),
      evidence: [...r.evidence, ...(opts.evidence ?? [])],
      ...(baseline === undefined ? {} : { baseline }),
      ...(result === undefined ? {} : { result }),
      ...(rollbackTaskId ? { rollbackTaskId } : {}),
    };
    return save(next, lessonMemoryId ? { lessonMemoryId } : {}, true);
  }

  const service: ChangeLedgerService = {
    async propose(agentId, p, taskId) {
      const now = clock();
      const base = { id: newId("chg"), agentId, createdAt: now.toISOString(), ...(taskId ? { taskId } : {}) };
      const locale = personLocale();
      const fields: Record<string, unknown> = {};
      for (const key of PROPOSAL_FIELDS) {
        const value = (p as Record<string, unknown> | undefined)?.[key];
        if (value !== undefined) fields[key] = value;
      }
      if (typeof fields.resource === "string") fields.resource = normalizeResourceKey(fields.resource);
      const sent = ChangeRecord.safeParse({ ...fields, ...base, status: "rejected" });
      if (!sent.success) throw new ServiceError("invalid-change-proposal", 400, `invalid change proposal: ${issuesOf(sent.error)}`);
      const reject = (rejectionCode: ChangeRejection, rejectionReason: string, critic?: { necessity: Necessity; reason: string }): ChangeRecord =>
        insert({ ...sent.data, status: "rejected", rejectionCode, rejectionReason, ...(critic ? { necessity: critic.necessity, necessityReason: critic.reason } : {}) });

      if (sent.data.evidence.length === 0) return reject("missing-evidence", t(locale, "change.noEvidence"));
      const parsed = ChangeProposal.safeParse(fields);
      if (!parsed.success) return reject("invalid", t(locale, "change.invalid", { issues: issuesOf(parsed.error) }));
      const proposal = parsed.data;
      if (!hasData(proposal.evidence)) return reject("missing-evidence", t(locale, "change.noEvidence"));
      const noDecision = decisionProblem(proposal, locale);
      if (noDecision) return reject("invalid", noDecision);

      const last = lastApplied(proposal.resource, proposal.kind);
      if (last?.appliedAt && last.cooldownUntil && now.getTime() < Date.parse(last.cooldownUntil)) {
        const appliedAt = Date.parse(last.appliedAt);
        const newData = proposal.evidence.some((e) => {
          const at = Date.parse(e.source.at);
          return e.source.kind === "tool" && at > appliedAt && at <= now.getTime();
        });
        if (!newData) {
          return reject(
            "cooldown",
            t(locale, "change.cooldown", {
              resource: proposal.resource,
              kind: proposal.kind,
              appliedAt: last.appliedAt.slice(0, 10),
              until: last.cooldownUntil.slice(0, 10),
            }),
          );
        }
      }

      let critic: { necessity: Necessity; reason: string } | undefined;
      try {
        const verdict = await necessityCheck({ agentId, proposal, history: history(proposal.resource) });
        critic = { necessity: verdict.necessity, reason: verdict.reason.trim() };
        if (verdict.warning) warn(agentId, taskId, verdict.warning);
        if (verdict.necessity === "not-needed") {
          const reason = [t(locale, "change.notNeeded", { reason: verdict.reason }), verdict.warning].filter(Boolean).join(" ");
          return reject("not-needed", reason, critic);
        }
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        warn(agentId, taskId, t(locale, "change.necessityFailed", { resource: proposal.resource, error }));
      }

      return insert({ ...proposal, ...base, status: "proposed", ...(critic ? { necessity: critic.necessity, ...(critic.reason ? { necessityReason: critic.reason } : {}) } : {}) });
    },

    get,

    authorize(id, by) {
      const locale = agentLocale(by.agentId);
      const no = (key: MessageKey, vars: Record<string, string> = {}) => ({ ok: false as const, reason: t(locale, key, { id, ...vars }) });
      const r = get(id);
      if (!r) return no("auth.unknown");
      if (r.agentId !== by.agentId) return no("auth.notOwner");
      if (r.status === "applied" || r.status === "measuring") {
        if (!by.taskId || r.taskId !== by.taskId) return no("auth.otherTask");
      } else if (r.status !== "proposed") {
        return no("auth.status", { status: r.status });
      }
      const other = deps.db.get<{ id: string }>(
        `SELECT id FROM change_records
         WHERE resource = ? AND kind = ? AND id <> ? AND applied_seq > (SELECT created_seq FROM change_records WHERE id = ?)
         ORDER BY applied_seq LIMIT 1`,
        [r.resource, r.kind, r.id, r.id],
      );
      if (other) return no("auth.superseded", { other: other.id, kind: r.kind, resource: r.resource });
      return { ok: true, record: r };
    },

    markApplied(id, measuredBaseline) {
      const r = get(id);
      if (!r) throw new ServiceError("change-not-found", 404, `change ${id} not found`);
      if (r.status === "rejected") throw new ServiceError("change-rejected", 409, `change ${id} was rejected and cannot be applied`);
      if (r.status !== "proposed") return r;
      const now = clock();
      const measureAt = addDays(now, r.measureAfterDays);
      const baseline = finite(measuredBaseline) ?? finite(r.baseline);
      const next: ChangeRecord = {
        ...r,
        status: deps.scheduler ? "measuring" : "applied",
        appliedAt: now.toISOString(),
        measureAt,
        cooldownUntil: addDays(now, cooldownDays(r.kind)),
        ...(baseline === undefined ? {} : { baseline }),
      };
      const job = deps.scheduler?.enqueue(MEASURE_QUEUE, JOB_KIND.changeMeasure, { changeId: id }, { runAt: measureAt, agentId: r.agentId });
      const saved = save(next, { appliedSeq: nextSeq(), ...(job ? { measureJobId: job.id } : {}) });
      markDecisionExecuted(saved);
      return saved;
    },

    evaluate(id, result, opts = {}) {
      const running = evaluations.get(id);
      if (running) return running;
      const work = runEvaluation(id, result, opts).finally(() => evaluations.delete(id));
      evaluations.set(id, work);
      return work;
    },

    list(filter) {
      const where: string[] = [];
      const params: (string | number)[] = [];
      if (filter?.resource) {
        where.push("resource = ?");
        params.push(normalizeResourceKey(filter.resource));
      }
      if (filter?.agentId) {
        where.push("agent_id = ?");
        params.push(filter.agentId);
      }
      if (filter?.status?.length) {
        where.push(`status IN (${filter.status.map(() => "?").join(", ")})`);
        params.push(...filter.status);
      }
      const sql = `SELECT json FROM change_records ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY created_at DESC, rowid DESC LIMIT ?`;
      return deps.db.all<JsonRow>(sql, [...params, listLimit(filter?.limit)]).map((r) => JSON.parse(r.json) as ChangeRecord);
    },

    stats(filter) {
      const where: string[] = [];
      const params: string[] = [];
      if (filter?.agentId) {
        where.push("agent_id = ?");
        params.push(filter.agentId);
      }
      if (filter?.since) {
        where.push("created_at >= ?");
        params.push(filter.since);
      }
      const rows = deps.db.all<StatsRow>(
        `SELECT status, rejection_code, verdict, COUNT(*) AS n FROM change_records ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         GROUP BY status, rejection_code, verdict`,
        params,
      );
      const s: ChangeLedgerStats = { proposed: 0, rejected: 0, rejectedBy: {}, applied: 0, kept: 0, reverted: 0, verdicts: {}, busyRate: null };
      for (const { status, rejection_code: code, verdict, n } of rows) {
        s.proposed += n;
        if (status === "rejected") s.rejected += n;
        if (code) s.rejectedBy[code] = (s.rejectedBy[code] ?? 0) + n;
        if (APPLIED.includes(status)) s.applied += n;
        if (status === "kept") s.kept += n;
        if (status === "reverted") s.reverted += n;
        if (verdict) s.verdicts[verdict] = (s.verdicts[verdict] ?? 0) + n;
      }
      const busy = (s.rejectedBy["not-needed"] ?? 0) + (s.rejectedBy.cooldown ?? 0) + (s.verdicts["no-effect"] ?? 0);
      s.busyRate = s.proposed === 0 ? null : busy / s.proposed;
      return s;
    },

    measureTask,
  };

  deps.scheduler?.registerHandler(JOB_KIND.changeMeasure, async (job) => {
    const id = typeof job.payload["changeId"] === "string" ? job.payload["changeId"] : "";
    const r = get(id);
    if (!r || (r.status !== "measuring" && r.status !== "applied")) return { changeId: id, skipped: true };
    const locale = personLocale();
    let value: number | undefined;
    if (deps.measure) {
      try {
        value = finite(await deps.measure(r));
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        warn(r.agentId, r.taskId, t(locale, "change.measureFailed", { id, metric: r.metric, error }));
      }
    }
    if (value !== undefined) {
      const evidence: Evidence = {
        claim: t(locale, "evidence.measured", { metric: r.metric }),
        value: String(value),
        source: { kind: "system", ref: `change:${id}`, title: r.metric, at: nowIso(clock) },
        trust: "unverified",
      };
      const done = await service.evaluate(id, value, { evidence: [evidence] });
      return { changeId: id, status: done.status, verdict: done.verdict };
    }
    const existing = measureTask(id);
    if (existing) return { changeId: id, measureTaskId: existing };
    const vars = { id: r.id, resource: r.resource, metric: r.metric, baseline: r.baseline ?? t(locale, "value.unknown") };
    const task = await deps.createTask(
      {
        text: t(locale, "change.measureTask", vars),
        toAgentId: r.agentId,
        type: "change-measure",
        priority: "normal",
        doneWhen: [t(locale, "change.measureDone", vars)],
        attachments: [],
      },
      r.agentId,
    );
    deps.db.run("UPDATE change_records SET measure_task_id = ?, updated_at = ? WHERE id = ?", [task.id, nowIso(clock), id]);
    return { changeId: id, measureTaskId: task.id };
  });

  return service;
}
