import { Goal, KpiReading, nowIso, ServiceError, systemClock, type AgentRegistry, type Clock, type EventBus, type GoalService, type Kpi, type Scheduler } from "@teambot/contracts";
import { DocTable, fromJson, toJson, type Db } from "@teambot/store";
import { t, type Locale } from "./i18n.ts";

export interface GoalServiceDeps {
  db: Db;
  /** goal.updated on every change of a goal (also when a reading moves a KPI). */
  events?: EventBus;
  /** When given, every active goal gets a review routine (trigger goal-check, on the goal's reviewCron). */
  scheduler?: Pick<Scheduler, "routines" | "upsertRoutine" | "removeRoutine">;
  /** Picks the routine's agent when a goal has no owner (the chief of staff). */
  registry?: Pick<AgentRegistry, "chiefOfStaff">;
  promptsDir?: string;
  /**
   * Settings.locale (a getter, read when the text is written; a fixed value for tests): the language of what the
   * person reads, such as notifications, engine-written task results and titles, chat system messages and the
   * goal-check routine. Prompts for the agent keep the agent's language (CONTRACT-DECISIONS section 16). Default "nl".
   */
  locale?: Locale | (() => Locale);
  now?: Clock;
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
  /**
   * Records the status a goal review found. noticeDue is true exactly once: on the NO_DATA_NOTICE_AFTER-th review in a
   * row without data. A reading (or a review that finds data) resets the streak.
   */
  noteReview(goalId: string, status: KpiStatus): { noDataStreak: number; noticeDue: boolean };
  /**
   * Rewrites the name and instruction of every goal-check routine whose text is not in the current locale (after the
   * person changed the language, and on start for older installs). Returns how many routines changed.
   */
  relabel(): number;
}

export const goalRoutineId = (goalId: string): string => `rtn_goal_${goalId}`;

/** Reviews without any measurement in a row before the person hears that the goal is not measured. */
export const NO_DATA_NOTICE_AFTER = 2;

/** Readings without improvement in a row before a KPI counts as off track. */
const STALL_READINGS = 3;

type ReadingRow = { goal_id: string; kpi_id: string; value: number; at: string; source: string };

export function createGoalService(deps: GoalServiceDeps): GoalServiceImpl {
  const { db } = deps;
  const now = deps.now ?? systemClock;
  const goals = new DocTable<Goal>(db, "orch_goals", (v) => Goal.parse(v));
  db.migrate("orchestrator.goals", [
    `CREATE TABLE orch_kpi_readings (seq INTEGER PRIMARY KEY AUTOINCREMENT, goal_id TEXT NOT NULL, kpi_id TEXT NOT NULL,
       value REAL NOT NULL, at TEXT NOT NULL, source TEXT NOT NULL);
     CREATE INDEX orch_kpi_readings_goal ON orch_kpi_readings(goal_id, kpi_id, at);`,
    `CREATE TABLE orch_goal_reviews (goal_id TEXT PRIMARY KEY, no_data_streak INTEGER NOT NULL, notified INTEGER NOT NULL,
       reviewed_at TEXT NOT NULL);`,
  ]);
  const personLocale = (): Locale => (typeof deps.locale === "function" ? deps.locale() : deps.locale) ?? "nl";
  /** The goal-check routine as the person sees it in the routines screen: name and instruction in their language. */
  const reviewText = (goal: Goal) => {
    const loc = personLocale();
    return { name: t(loc, "goalReview.title", { title: goal.title }), instruction: t(loc, "goalReview.instruction", { title: goal.title }) };
  };

  const publish = (g: Goal) => deps.events?.publish({ type: "goal.updated", ...(g.ownerAgentId ? { agentId: g.ownerAgentId } : {}), data: g });
  const resetReviews = (goalId: string) => db.run("DELETE FROM orch_goal_reviews WHERE goal_id = ?", [goalId]);

  function readings(goalId: string, kpiId?: string): KpiReading[] {
    const rows = kpiId
      ? db.all<ReadingRow>("SELECT * FROM orch_kpi_readings WHERE goal_id = ? AND kpi_id = ? ORDER BY at, seq", [goalId, kpiId])
      : db.all<ReadingRow>("SELECT * FROM orch_kpi_readings WHERE goal_id = ? ORDER BY at, seq", [goalId]);
    return rows.map((r) => KpiReading.parse({ goalId: r.goal_id, kpiId: r.kpi_id, value: r.value, at: r.at, source: fromJson(r.source, {}) }));
  }

  function scheduleReview(goal: Goal): void {
    const s = deps.scheduler;
    if (!s) return;
    const id = goalRoutineId(goal.id);
    const prev = s.routines().find((r) => r.id === id);
    const agentId = goal.ownerAgentId ?? deps.registry?.chiefOfStaff()?.id;
    if (goal.status !== "active" || !agentId) {
      if (prev) s.removeRoutine(id);
      return;
    }
    s.upsertRoutine({
      id,
      ...reviewText(goal),
      agentId,
      trigger: { kind: "goal-check", goalId: goal.id },
      taskType: "goal-review",
      budget: prev?.budget ?? {},
      catchUp: "run-once",
      wakePc: false,
      quietWhenNothing: true,
      enabled: prev?.enabled ?? true,
      createdAt: prev?.createdAt ?? nowIso(now),
    });
  }

  function upsert(goal: Goal): Goal {
    const prev = goals.get(goal.id);
    const next = goals.put(Goal.parse({ ...goal, createdAt: prev?.createdAt ?? goal.createdAt ?? nowIso(now), updatedAt: nowIso(now) }));
    scheduleReview(next);
    publish(next);
    return next;
  }

  function recordReading(r: KpiReading): void {
    const reading = KpiReading.parse(r);
    const goal = goals.get(reading.goalId);
    if (!goal) throw new ServiceError("goal-not-found", 404, `unknown goal ${reading.goalId}`);
    const kpi = goal.kpis.find((k) => k.id === reading.kpiId);
    if (!kpi) throw new ServiceError("kpi-not-found", 404, `unknown kpi ${reading.kpiId} on goal ${reading.goalId}`);
    const next = db.tx(() => {
      db.run("INSERT INTO orch_kpi_readings (goal_id, kpi_id, value, at, source) VALUES (?, ?, ?, ?, ?)", [reading.goalId, reading.kpiId, reading.value, reading.at, toJson(reading.source)]);
      const latest = !kpi.measuredAt || reading.at >= kpi.measuredAt;
      const kpis = goal.kpis.map((k): Kpi =>
        k.id !== kpi.id
          ? k
          : { ...k, baseline: k.baseline ?? reading.value, ...(latest ? { current: reading.value, measuredAt: reading.at, source: reading.source } : {}) },
      );
      resetReviews(goal.id);
      return goals.put(Goal.parse({ ...goal, kpis, updatedAt: nowIso(now) }));
    });
    publish(next);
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
    const at = nowIso(now);
    const overdueMilestones = goal.milestones.filter((m) => !m.done && m.due !== undefined && m.due < at).map((m) => m.title);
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

  function noteReview(goalId: string, status: KpiStatus): { noDataStreak: number; noticeDue: boolean } {
    if (status !== "no-data") {
      resetReviews(goalId);
      return { noDataStreak: 0, noticeDue: false };
    }
    return db.tx(() => {
      const row = db.get<{ no_data_streak: number; notified: number }>("SELECT no_data_streak, notified FROM orch_goal_reviews WHERE goal_id = ?", [goalId]);
      const streak = (row?.no_data_streak ?? 0) + 1;
      const noticeDue = streak >= NO_DATA_NOTICE_AFTER && !row?.notified;
      db.run(
        `INSERT INTO orch_goal_reviews (goal_id, no_data_streak, notified, reviewed_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(goal_id) DO UPDATE SET no_data_streak = excluded.no_data_streak, notified = excluded.notified, reviewed_at = excluded.reviewed_at`,
        [goalId, streak, noticeDue || row?.notified ? 1 : 0, nowIso(now)],
      );
      return { noDataStreak: streak, noticeDue };
    });
  }

  function relabel(): number {
    const s = deps.scheduler;
    if (!s) return 0;
    const routines = new Map(s.routines().map((r) => [r.id, r]));
    let changed = 0;
    for (const goal of goals.all()) {
      const r = routines.get(goalRoutineId(goal.id));
      if (!r) continue;
      const want = reviewText(goal);
      if (r.name === want.name && r.instruction === want.instruction) continue;
      scheduleReview(goal);
      changed++;
    }
    return changed;
  }

  return {
    relabel,
    list: () => goals.all(),
    get: (id) => goals.get(id),
    upsert,
    recordReading,
    readings,
    review,
    progress,
    noteReview,
    remove(id) {
      db.tx(() => {
        goals.delete(id);
        db.run("DELETE FROM orch_kpi_readings WHERE goal_id = ?", [id]);
        resetReviews(id);
      });
      if (deps.scheduler?.routines().some((r) => r.id === goalRoutineId(id))) deps.scheduler.removeRoutine(goalRoutineId(id));
    },
  };
}
