import {
  ChangeProposal,
  ChangeRecord,
  DEFAULT_COOLDOWN_DAYS,
  newId,
  type AgentDefinition,
  type AgentRegistry,
  type ChangeKind,
  type ChangeLedger,
  type EventBus,
  type Locale,
  type MemoryService,
  type ModelGateway,
  type ModelRef,
  type Orchestrator,
  type Scheduler,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { z } from "zod";
import { criticCandidates, hasData, runCritic } from "./critic.ts";
import { t, type MessageKey } from "./i18n.ts";
import { createPromptLoader } from "./prompts.ts";
import { migrate } from "./schema.ts";

export type Necessity = "needed" | "questionable" | "not-needed";

export type NecessityCheck = (input: {
  agentId: string;
  proposal: ChangeProposal;
  /** Earlier changes on the same resource, newest first. */
  history: ChangeRecord[];
}) => Promise<{ necessity: Necessity; reason: string; model?: string }>;

export type RejectionCode = "invalid" | "missing-evidence" | "cooldown" | "not-needed";

export type MetricDirection = "up" | "down";

export interface ChangeLedgerDeps {
  db: Db;
  events: EventBus;
  /** Creates the rollback task on revert (and the measurement task when no `measure` is given). Wire to Orchestrator.submit. */
  createTask: Orchestrator["submit"];
  /** When present, markApplied schedules a "change.measure" job at measureAt and the ledger handles it. */
  scheduler?: Pick<Scheduler, "enqueue" | "registerHandler">;
  /** When present, lessons are stored as memory items of kind "lesson". */
  memory?: Pick<MemoryService, "write">;
  /** When present (and no necessityCheck), a critic model judges whether each change is needed at all. */
  models?: Pick<ModelGateway, "generate" | "resolve">;
  /** Used for the proposer's model (critic independence), criticModel, team and language. */
  agents?: Pick<AgentRegistry, "get">;
  /** Reads the metric at measureAt; without it the measurement job hands the measuring to the agent as a task. */
  measure?: (record: ChangeRecord) => Promise<number | undefined>;
  necessityCheck?: NecessityCheck;
  criticModels?: ModelRef[];
  cooldownDays?: Partial<Record<ChangeKind, number>>;
  /** Relative change of the metric below which a change counts as "no-effect". Default 0.05 (5 %). */
  minRelativeEffect?: number;
  // CONTRACT-PROPOSAL: ChangeProposal.metricDirection ("up" | "down", like Kpi.direction) instead of guessing.
  metricDirection?: (metric: string) => MetricDirection;
  promptsDir?: string;
  now?: () => Date;
}

export interface ChangeLedgerStats {
  /** Every proposal, rejected ones included. */
  proposed: number;
  rejected: number;
  rejectedAsUnnecessary: number;
  rejectedCooldown: number;
  rejectedMissingEvidence: number;
  rejectedInvalid: number;
  /** Accepted, not applied yet. */
  pending: number;
  /** Ever applied (applied + measuring + kept + reverted). */
  applied: number;
  /** Applied and not evaluated yet. */
  measuring: number;
  kept: number;
  reverted: number;
  revertedNoEffect: number;
  /**
   * The anti-busy number: share of proposals that were busywork (not needed, churn during cooldown, or
   * applied and reverted for having no effect). It should go down over time. null when there are no proposals.
   */
  busyRate: number | null;
}

export interface ChangeLedgerService extends ChangeLedger {
  get(id: string): ChangeRecord | undefined;
  stats(filter?: { agentId?: string; since?: string }): ChangeLedgerStats;
}

export const MEASURE_JOB_KIND = "change.measure";
export const MEASURE_QUEUE = "council";

const NecessityOutput = z.object({
  necessity: z.enum(["needed", "questionable", "not-needed"]),
  reason: z.string(),
});
const NECESSITY_JSON_SCHEMA = z.toJSONSchema(NecessityOutput, { io: "input" }) as Record<string, unknown>;

const LOWER_IS_BETTER =
  /(position|rank|bounce|cost|cpc|cpa|cpl|cpm|spend|latency|load.?time|lcp|cls|inp|ttfb|error|fail|churn|unsubscrib|complaint|refund|exit)/i;

export function defaultMetricDirection(metric: string): MetricDirection {
  return LOWER_IS_BETTER.test(metric) ? "down" : "up";
}

export function judgeEffect(
  baseline: number | undefined,
  result: number | undefined,
  direction: MetricDirection,
  minRelativeEffect: number,
): NonNullable<ChangeRecord["verdict"]> {
  if (baseline === undefined || result === undefined || !Number.isFinite(baseline) || !Number.isFinite(result)) {
    return "inconclusive";
  }
  const gain = direction === "up" ? result - baseline : baseline - result;
  const relative = baseline === 0 ? Math.sign(gain) : gain / Math.abs(baseline);
  if (relative >= minRelativeEffect) return "improved";
  if (relative <= -minRelativeEffect) return "worse";
  return "no-effect";
}

interface Row {
  json: string;
  rejection_code: string | null;
  status: string;
}

const addDays = (d: Date, days: number): string => new Date(d.getTime() + days * 86_400_000).toISOString();

/** NaN and Infinity serialise to null in JSON and would corrupt the stored record. */
const finite = (n: number | undefined): number | undefined => (n !== undefined && Number.isFinite(n) ? n : undefined);

export function createChangeLedger(deps: ChangeLedgerDeps): ChangeLedgerService {
  migrate(deps.db);
  const clock = deps.now ?? (() => new Date());
  const prompt = createPromptLoader(deps.promptsDir);
  const minEffect = deps.minRelativeEffect ?? 0.05;
  const direction = deps.metricDirection ?? defaultMetricDirection;
  const cooldownDays = (kind: ChangeKind): number => deps.cooldownDays?.[kind] ?? DEFAULT_COOLDOWN_DAYS[kind] ?? 14;
  const evaluating = new Set<string>();

  const agentOf = (id: string): AgentDefinition | undefined => deps.agents?.get(id);
  const localeOf = (id: string): Locale => agentOf(id)?.language ?? "nl";

  const get = (id: string): ChangeRecord | undefined => {
    const r = deps.db.get<Row>("SELECT json FROM change_records WHERE id = ?", [id]);
    return r ? (JSON.parse(r.json) as ChangeRecord) : undefined;
  };

  const publish = (r: ChangeRecord): void => {
    const parsed = ChangeRecord.safeParse(r);
    if (parsed.success) {
      deps.events.publish({ type: "change.recorded", agentId: r.agentId, taskId: r.taskId, data: parsed.data });
    } else {
      // A rejected record without evidence cannot pass ChangeRecord (evidence.min(1)); report it as a system event.
      deps.events.publish({
        type: "system",
        agentId: r.agentId,
        taskId: r.taskId,
        data: { level: "info", message: `change ${r.id} ${r.status}: ${r.rejectionReason ?? ""}`.trim() },
      });
    }
  };

  const insert = (r: ChangeRecord, extra: { rejectionCode?: RejectionCode; necessity?: Necessity } = {}): ChangeRecord => {
    const now = clock().toISOString();
    deps.db.run(
      `INSERT INTO change_records (id, agent_id, resource, kind, status, rejection_code, necessity, json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        r.id,
        r.agentId,
        String(r.resource ?? ""),
        String(r.kind ?? ""),
        r.status,
        extra.rejectionCode ?? null,
        extra.necessity ?? null,
        JSON.stringify(r),
        r.createdAt,
        now,
      ],
    );
    publish(r);
    return r;
  };

  const update = (
    r: ChangeRecord,
    extra: { measureJobId?: string; rollbackTaskId?: string; lessonMemoryId?: string } = {},
  ): ChangeRecord => {
    deps.db.run(
      `UPDATE change_records SET status = ?, applied_at = ?, cooldown_until = ?, json = ?, updated_at = ?,
         measure_job_id = COALESCE(?, measure_job_id), rollback_task_id = COALESCE(?, rollback_task_id),
         lesson_memory_id = COALESCE(?, lesson_memory_id)
       WHERE id = ?`,
      [
        r.status,
        r.appliedAt ?? null,
        r.cooldownUntil ?? null,
        JSON.stringify(r),
        clock().toISOString(),
        extra.measureJobId ?? null,
        extra.rollbackTaskId ?? null,
        extra.lessonMemoryId ?? null,
        r.id,
      ],
    );
    publish(r);
    return r;
  };

  const history = (resource: string): ChangeRecord[] =>
    deps.db
      .all<Row>("SELECT json FROM change_records WHERE resource = ? ORDER BY created_at DESC, rowid DESC LIMIT 10", [resource])
      .map((r) => JSON.parse(r.json) as ChangeRecord);

  const lastApplied = (resource: string, kind: ChangeKind): ChangeRecord | undefined => {
    const r = deps.db.get<Row>(
      "SELECT json FROM change_records WHERE resource = ? AND kind = ? AND applied_at IS NOT NULL ORDER BY applied_at DESC LIMIT 1",
      [resource, kind],
    );
    return r ? (JSON.parse(r.json) as ChangeRecord) : undefined;
  };

  const modelNecessityCheck: NecessityCheck | undefined = deps.models
    ? async ({ agentId, proposal, history: past }) => {
        const models = deps.models!;
        const agent = agentOf(agentId);
        const locale = agent?.language ?? "nl";
        const candidates = await criticCandidates(models, agent, deps.criticModels);
        if (candidates.length === 0) throw new Error("no critic model configured");
        const run = await runCritic({
          models,
          candidates,
          proposer: agent?.model.primary,
          schema: NecessityOutput,
          jsonSchema: NECESSITY_JSON_SCHEMA,
          system: prompt("change-necessity.system", { language: t(locale, "prompt.language") }),
          user: prompt("change-necessity.user", {
            today: clock().toISOString().slice(0, 10),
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
        return { ...run.value, model: run.model };
      }
    : undefined;
  const necessityCheck = deps.necessityCheck ?? modelNecessityCheck;

  const reject = (
    base: Pick<ChangeRecord, "id" | "agentId" | "taskId" | "createdAt">,
    p: unknown,
    code: RejectionCode,
    reason: string,
    necessity?: Necessity,
  ): ChangeRecord => {
    const record = { ...(p as ChangeProposal), ...base, status: "rejected", rejectionReason: reason } as ChangeRecord;
    return insert(record, { rejectionCode: code, ...(necessity ? { necessity } : {}) });
  };

  async function evaluate(id: string, measured: number | undefined): Promise<ChangeRecord> {
    const result = finite(measured);
    const r = get(id);
    if (!r) throw new Error(`change ${id} not found`);
    if (r.status === "kept" || r.status === "reverted") return r;
    if (r.status !== "applied" && r.status !== "measuring") {
      throw new Error(`change ${id} is ${r.status}; only applied changes can be evaluated`);
    }
    if (evaluating.has(id)) return r;
    evaluating.add(id);
    try {
      const locale = localeOf(r.agentId);
      const verdict = judgeEffect(r.baseline, result, direction(r.metric), minEffect);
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
        baseline: r.baseline ?? unknown,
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
      const next: ChangeRecord = {
        ...r,
        status: revert ? "reverted" : "kept",
        verdict,
        lesson,
        ...(result === undefined ? {} : { result }),
      };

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
              source: { kind: "system", ref: `change:${r.id}`, title: r.metric, at: clock().toISOString() },
              confidence: verdict === "inconclusive" ? 0.3 : verdict === "no-effect" ? 0.6 : 0.8,
              entityIds: [r.resource],
              tags: ["change", r.kind, verdict],
              pinned: false,
            },
            "change-ledger",
          ).id;
        } catch (err) {
          deps.events.publish({
            type: "system",
            agentId: r.agentId,
            data: { level: "warn", message: `lesson for change ${r.id} not stored: ${err instanceof Error ? err.message : String(err)}` },
          });
        }
      }
      return update(next, {
        ...(rollbackTaskId ? { rollbackTaskId } : {}),
        ...(lessonMemoryId ? { lessonMemoryId } : {}),
      });
    } finally {
      evaluating.delete(id);
    }
  }

  const service: ChangeLedgerService = {
    async propose(agentId, p, taskId) {
      const now = clock();
      const base = { id: newId("chg"), agentId, createdAt: now.toISOString(), ...(taskId ? { taskId } : {}) };
      const locale = localeOf(agentId);
      const evidence: unknown = (p as Partial<ChangeProposal> | undefined)?.evidence;
      if (!Array.isArray(evidence) || evidence.length === 0) {
        return reject(base, p, "missing-evidence", t(locale, "change.noEvidence"));
      }
      const parsed = ChangeProposal.safeParse(p);
      if (!parsed.success) {
        const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "proposal"}: ${i.message}`).join("; ");
        return reject(base, p, "invalid", t(locale, "change.invalid", { issues }));
      }
      const proposal = parsed.data;
      if (!hasData(proposal.evidence)) {
        return reject(base, proposal, "missing-evidence", t(locale, "change.noEvidence"));
      }

      const last = lastApplied(proposal.resource, proposal.kind);
      if (last?.appliedAt && last.cooldownUntil && now.getTime() < Date.parse(last.cooldownUntil)) {
        const appliedAt = Date.parse(last.appliedAt);
        const newData = proposal.evidence.some((e) => {
          const at = Date.parse(e.source.at);
          return e.source.kind !== "agent" && at > appliedAt && at <= now.getTime();
        });
        if (!newData) {
          return reject(
            base,
            proposal,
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

      let necessity: Necessity | undefined;
      if (necessityCheck) {
        try {
          const verdict = await necessityCheck({ agentId, proposal, history: history(proposal.resource) });
          necessity = verdict.necessity;
          if (verdict.necessity === "not-needed") {
            return reject(base, proposal, "not-needed", t(locale, "change.notNeeded", { reason: verdict.reason }), necessity);
          }
        } catch (err) {
          deps.events.publish({
            type: "system",
            agentId,
            taskId,
            data: {
              level: "warn",
              message: t(locale, "change.necessityFailed", {
                resource: proposal.resource,
                error: err instanceof Error ? err.message : String(err),
              }),
            },
          });
        }
      }

      return insert({ ...proposal, ...base, status: "proposed" }, necessity ? { necessity } : {});
    },

    markApplied(id, measuredBaseline) {
      const baseline = finite(measuredBaseline);
      const r = get(id);
      if (!r) throw new Error(`change ${id} not found`);
      if (r.status !== "proposed") throw new Error(`change ${id} is ${r.status}; only proposed changes can be applied`);
      const now = clock();
      const measureAt = addDays(now, r.measureAfterDays);
      const next: ChangeRecord = {
        ...r,
        status: deps.scheduler ? "measuring" : "applied",
        appliedAt: now.toISOString(),
        measureAt,
        cooldownUntil: addDays(now, cooldownDays(r.kind)),
        ...(baseline === undefined ? {} : { baseline }),
      };
      const job = deps.scheduler?.enqueue(MEASURE_QUEUE, MEASURE_JOB_KIND, { changeId: id }, { runAt: measureAt });
      return update(next, job ? { measureJobId: job.id } : {});
    },

    evaluate,

    list(filter) {
      const where: string[] = [];
      const params: string[] = [];
      if (filter?.resource) {
        where.push("resource = ?");
        params.push(filter.resource);
      }
      if (filter?.status?.length) {
        where.push(`status IN (${filter.status.map(() => "?").join(", ")})`);
        params.push(...filter.status);
      }
      const sql = `SELECT json FROM change_records ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC`;
      return deps.db.all<Row>(sql, params).map((r) => JSON.parse(r.json) as ChangeRecord);
    },

    get,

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
      const rows = deps.db.all<Row>(
        `SELECT status, rejection_code, json FROM change_records ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`,
        params,
      );
      const count = (fn: (r: Row) => boolean): number => rows.filter(fn).length;
      const revertedNoEffect = count((r) => r.status === "reverted" && (JSON.parse(r.json) as ChangeRecord).verdict === "no-effect");
      const s: ChangeLedgerStats = {
        proposed: rows.length,
        rejected: count((r) => r.status === "rejected"),
        rejectedAsUnnecessary: count((r) => r.rejection_code === "not-needed"),
        rejectedCooldown: count((r) => r.rejection_code === "cooldown"),
        rejectedMissingEvidence: count((r) => r.rejection_code === "missing-evidence"),
        rejectedInvalid: count((r) => r.rejection_code === "invalid"),
        pending: count((r) => r.status === "proposed"),
        applied: count((r) => ["applied", "measuring", "kept", "reverted"].includes(r.status)),
        measuring: count((r) => r.status === "measuring" || r.status === "applied"),
        kept: count((r) => r.status === "kept"),
        reverted: count((r) => r.status === "reverted"),
        revertedNoEffect,
        busyRate: null,
      };
      s.busyRate = s.proposed === 0 ? null : (s.rejectedAsUnnecessary + s.rejectedCooldown + revertedNoEffect) / s.proposed;
      return s;
    },
  };

  deps.scheduler?.registerHandler(MEASURE_JOB_KIND, async (job) => {
    const id = typeof job.payload["changeId"] === "string" ? job.payload["changeId"] : "";
    const r = get(id);
    if (!r || (r.status !== "measuring" && r.status !== "applied")) return { skipped: true };
    if (deps.measure) return evaluate(id, await deps.measure(r));
    const locale = localeOf(r.agentId);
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
    return { measureTaskId: task.id };
  });

  return service;
}
