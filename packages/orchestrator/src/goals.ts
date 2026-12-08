import { Goal, KpiReading, nowIso, type AgentRegistry, type GoalService, type Kpi, type Scheduler } from "@teambot/contracts";
import { DocTable, fromJson, toJson, type Db } from "@teambot/store";
import { t, type Locale } from "./i18n.ts";
import { createPrompts, type Prompts } from "./prompts.ts";

export interface GoalServiceDeps {
  db: Db;
  /** When given, every active goal gets a review routine on its reviewCron. */
  scheduler?: Scheduler;
  /** Picks the routine's agent when a goal has no owner (the chief of staff). */
  registry?: AgentRegistry;
  promptsDir?: string;
  locale?: Locale;
}

export type KpiStatus = "achieved" | "on-track" | "off-track" | "no-data";

export interface KpiReview {
  kpiId: string;
  name: string;
  current?: number;
  target: number;
  status: KpiStatus;
  /** Change between the last two readings, signed so that positive is good. */
  trend?: number;
}

export interface GoalReview {
  goalId: string;
  status: KpiStatus;
  kpis: KpiReview[];
  overdueMilestones: string[];
  progress?: number;
}

export interface GoalServiceImpl extends GoalService {
  /** Code-only progress check: no model call. "off-track" is the only status that needs an agent. */
  review(goalId: string): GoalReview | undefined;
  progress(goalId: string): number | undefined;
  remove(id: string): void;
}

export const goalRoutineId = (goalId: string): string => `rtn_goal_${goalId}`;
export const goalMarker = (goalId: string): string => `[goal:${goalId}]`;
/** CONTRACT-PROPOSAL: Routine.goalId; until then the goal id travels in the routine instruction as [goal:<id>]. */
export const GOAL_MARKER = /\[goal:([A-Za-z0-9_-]{3,})\]/;

/** Readings without improvement in a row before a KPI counts as off track. */
const STALL_READINGS = 3;

export function createGoalService(deps: GoalServiceDeps): GoalServiceImpl {
  const { db } = deps;
  const goals = new DocTable<Goal>(db, "orch_goals", (v) => Goal.parse(v));
  db.migrate("orchestrator.goals", [
    `CREATE TABLE orch_kpi_readings (seq INTEGER PRIMARY KEY AUTOINCREMENT, goal_id TEXT NOT NULL, kpi_id TEXT NOT NULL,
       value REAL NOT NULL, at TEXT NOT NULL, source TEXT NOT NULL);
     CREATE INDEX orch_kpi_readings_goal ON orch_kpi_readings(goal_id, kpi_id, at);`,
  ]);
  let prompts: Prompts | undefined;
  const getPrompts = () => (prompts ??= createPrompts(deps.promptsDir));

  function readings(goalId: string, kpiId?: string): KpiReading[] {
    const rows = kpiId
      ? db.all<{ goal_id: string; kpi_id: string; value: number; at: string; source: string }>("SELECT * FROM orch_kpi_readings WHERE goal_id = ? AND kpi_id = ? ORDER BY at, seq", [goalId, kpiId])
      : db.all<{ goal_id: string; kpi_id: string; value: number; at: string; source: string }>("SELECT * FROM orch_kpi_readings WHERE goal_id = ? ORDER BY at, seq", [goalId]);
    return rows.map((r) => KpiReading.parse({ goalId: r.goal_id, kpiId: r.kpi_id, value: r.value, at: r.at, source: fromJson(r.source, {}) }));
  }

  function scheduleReview(goal: Goal): void {
    const s = deps.scheduler;
    if (!s) return;
    const agentId = goal.ownerAgentId ?? deps.registry?.chiefOfStaff()?.id;
    if (goal.status !== "active" || !agentId) {
      if (s.routines().some((r) => r.id === goalRoutineId(goal.id))) s.removeRoutine(goalRoutineId(goal.id));
      return;
    }
    const prev = s.routines().find((r) => r.id === goalRoutineId(goal.id));
    s.upsertRoutine({
      id: goalRoutineId(goal.id),
      name: t(deps.locale ?? "nl", "goalReview.title", { title: goal.title }),
      agentId,
      trigger: { kind: "cron", expr: goal.reviewCron, tz: "Europe/Amsterdam" },
      instruction: getPrompts().render("goal-review", { goalId: goal.id, marker: goalMarker(goal.id), title: goal.title }),
      taskType: "goal-review",
      budget: {},
      catchUp: "run-once",
      wakePc: false,
      quietWhenNothing: true,
      enabled: true,
      createdAt: prev?.createdAt ?? nowIso(),
    });
  }

  function upsert(goal: Goal): Goal {
    const prev = goals.get(goal.id);
    const next = goals.put(Goal.parse({ ...goal, createdAt: prev?.createdAt ?? goal.createdAt ?? nowIso(), updatedAt: nowIso() }));
    scheduleReview(next);
    return next;
  }

  function recordReading(r: KpiReading): void {
    const reading = KpiReading.parse(r);
    const goal = goals.get(reading.goalId);
    if (!goal) throw new Error(`unknown goal ${reading.goalId}`);
    const kpi = goal.kpis.find((k) => k.id === reading.kpiId);
    if (!kpi) throw new Error(`unknown kpi ${reading.kpiId} on goal ${reading.goalId}`);
    db.tx(() => {
      db.run("INSERT INTO orch_kpi_readings (goal_id, kpi_id, value, at, source) VALUES (?, ?, ?, ?, ?)", [reading.goalId, reading.kpiId, reading.value, reading.at, toJson(reading.source)]);
      const latest = !kpi.measuredAt || reading.at >= kpi.measuredAt;
      const kpis = goal.kpis.map((k): Kpi =>
        k.id !== kpi.id
          ? k
          : { ...k, baseline: k.baseline ?? reading.value, ...(latest ? { current: reading.value, measuredAt: reading.at, source: reading.source } : {}) },
      );
      goals.put(Goal.parse({ ...goal, kpis, updatedAt: nowIso() }));
    });
  }

  function reviewKpi(goal: Goal, kpi: Kpi): KpiReview {
    const rs = readings(goal.id, kpi.id);
    const sign = kpi.direction === "up" ? 1 : -1;
    const current = kpi.current ?? rs.at(-1)?.value;
    const base: KpiReview = { kpiId: kpi.id, name: kpi.name, target: kpi.target, status: "no-data", ...(current !== undefined ? { current } : {}) };
    if (current === undefined) return base;
    if (sign * (current - kpi.target) >= 0) return { ...base, status: "achieved" };
    const last = rs.at(-1)?.value;
    const prev = rs.at(-2)?.value;
    const trend = last !== undefined && prev !== undefined ? sign * (last - prev) : undefined;
    if (trend === undefined) return { ...base, status: "on-track" };
    const window = rs.slice(-STALL_READINGS).map((x) => x.value);
    const stalled = window.length >= STALL_READINGS && sign * ((window.at(-1) ?? 0) - (window[0] ?? 0)) <= 0;
    return { ...base, trend, status: trend < 0 || stalled ? "off-track" : "on-track" };
  }

  function progress(goalId: string): number | undefined {
    const goal = goals.get(goalId);
    if (!goal) return undefined;
    const parts = goal.kpis
      .filter((k) => k.current !== undefined)
      .map((k) => {
        const start = k.baseline ?? 0;
        const span = k.target - start;
        if (span === 0) return 1;
        return Math.min(1, Math.max(0, ((k.current ?? start) - start) / span));
      });
    return parts.length ? parts.reduce((a, b) => a + b, 0) / parts.length : undefined;
  }

  function review(goalId: string): GoalReview | undefined {
    const goal = goals.get(goalId);
    if (!goal) return undefined;
    const kpis = goal.kpis.map((k) => reviewKpi(goal, k));
    const now = nowIso();
    const overdueMilestones = goal.milestones.filter((m) => !m.done && m.due !== undefined && m.due < now).map((m) => m.title);
    const statuses = kpis.map((k) => k.status);
    const status: KpiStatus =
      statuses.includes("off-track") || overdueMilestones.length > 0
        ? "off-track"
        : statuses.length > 0 && statuses.every((s) => s === "achieved")
          ? "achieved"
          : statuses.some((s) => s === "on-track" || s === "achieved")
            ? "on-track"
            : "no-data";
    const p = progress(goalId);
    return { goalId, status, kpis, overdueMilestones, ...(p !== undefined ? { progress: p } : {}) };
  }

  return {
    list: () => goals.all(),
    get: (id) => goals.get(id),
    upsert,
    recordReading,
    readings,
    review,
    progress,
    remove(id) {
      db.tx(() => {
        goals.delete(id);
        db.run("DELETE FROM orch_kpi_readings WHERE goal_id = ?", [id]);
      });
      if (deps.scheduler?.routines().some((r) => r.id === goalRoutineId(id))) deps.scheduler.removeRoutine(goalRoutineId(id));
    },
  };
}
