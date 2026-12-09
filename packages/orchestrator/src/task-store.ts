import { nowIso, systemClock, Task, type Clock, type Evidence, type SubtaskSpec, type TaskOutcome, type TaskStepRecord } from "@teambot/contracts";
import { fromJson, toJson, type Db } from "@teambot/store";
import type { Understanding } from "./schemas.ts";

export const TERMINAL: ReadonlySet<Task["status"]> = new Set(["done", "failed", "cancelled"]);
export const isTerminal = (t: Task): boolean => TERMINAL.has(t.status);

/** Rungs of the stuck ladder, in order. */
export const LADDER = ["retry", "other-approach", "ask-colleague", "ask-user"] as const;
export type LadderRung = (typeof LADDER)[number];

/** What one earlier turn did, shown to the next turn (every turn on a CLI starts a fresh session). */
export interface TurnNote {
  turn: number;
  /** The report's outcome, or "error" / "no-report". */
  result: string;
  summary: string;
  findings: string[];
  /** Tools the turn called, without repeats. */
  tools: string[];
}

/** A tool call refused for good in this task: the policy, the person or a missing login (ToolResult.blockedBy). */
export interface Refusal {
  toolId: string;
  by: "policy" | "person" | "login";
  error: string;
}

/** The final result of a turn, kept between the verify and report steps. */
export interface TurnOutput {
  outcome: TaskOutcome;
  summary: string;
  evidence: Evidence[];
  followUps: { title: string; at?: string }[];
  runId?: string;
}

/** A delegation the owner asked for; children are created from it one slot at a time, so a crash never doubles one. */
export interface PendingDelegation {
  round: number;
  runId?: string;
  specs: (SubtaskSpec & { agentId: string })[];
  /** Budget ceiling per child (share of the parent's remaining usdPerTask). */
  budgetEach?: number;
}

/** Orchestrator-private progress of a task; the job handler re-reads it on every (re)start. */
export interface TaskState {
  taskId: string;
  /** Bumped on every enqueue, pause and cancel; a job whose payload carries an older gen exits at once. */
  gen: number;
  /** Scheduler job of the current gen. */
  jobId?: string;
  understanding?: Understanding;
  /** Turns run so far (all kinds). */
  attempts: number;
  /** Next stuck-ladder rung (index into LADDER); not reset by the person's answer, so the ladder never starts over. */
  ladder: number;
  /** Stuck or failed turns in this task (never reset); limits.maxStuck ends the task as blocked. */
  stuck: number;
  /** The person was asked about a lasting refusal; being blocked again after their answer ends the task. */
  blockAsked: boolean;
  lastFailure?: string;
  /** The last few turns, for the context of the next one. */
  turns: TurnNote[];
  /** Lasting refusals so far, one per tool. */
  refused: Refusal[];
  reworkDone: boolean;
  delegationRounds: number;
  /** Lines for the next turn: verification gaps, subtask results, advice, the user's answer. */
  feedback: string[];
  output?: TurnOutput;
  /** Hashes of earlier reports, for loop detection. */
  seen: string[];
  subtaskIds: string[];
  delegation?: PendingDelegation;
  consultTaskId?: string;
  question?: { text: string; options: string[] };
  /** Bumped per question, so every wait for an answer has its own key. */
  questionSeq: number;
  answer?: string;
  waitingOn?: string;
  currentRunId?: string;
  /** Approvals requested for this task and not resolved yet (from approval.* events). */
  pendingApprovals: string[];
  /** The last turn ended without a report from the agent. */
  unstructured?: boolean;
  /** Set when a job starts and during a turn; a job that never started has heartbeatAt < queuedAt. */
  heartbeatAt?: string;
  queuedAt?: string;
  /** Earliest start of the first job (scheduled follow-ups). */
  startAt?: string;
  /** The system paused the task until this time (model or usage limit); the job wakes on its timer. */
  resumeAt?: string;
  /** Parent and delegation slot that created this task. */
  origin?: { parentTaskId: string; round: number; index: number };
  /** Follow-up generation: a follow-up of a follow-up is 2. */
  followUpDepth: number;
  /** Lost jobs the watchdog replaced; capped so a job that keeps dying fails the task instead of looping. */
  restarts: number;
}

export const newState = (taskId: string): TaskState => ({
  taskId,
  gen: 0,
  attempts: 0,
  ladder: 0,
  stuck: 0,
  blockAsked: false,
  turns: [],
  refused: [],
  reworkDone: false,
  delegationRounds: 0,
  feedback: [],
  seen: [],
  subtaskIds: [],
  questionSeq: 0,
  pendingApprovals: [],
  followUpDepth: 0,
  restarts: 0,
});

export type StepName = TaskStepRecord["step"];

export interface ClaimRow {
  resource: string;
  taskId: string;
  agentId: string;
  at: string;
}

type TaskRow = { json: string };

export function createTaskStore(db: Db, now: Clock = systemClock) {
  db.migrate("orchestrator.tasks", [
    `CREATE TABLE orch_tasks (id TEXT PRIMARY KEY, owner_agent_id TEXT NOT NULL, status TEXT NOT NULL, goal_id TEXT,
       parent_task_id TEXT, json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
     CREATE INDEX orch_tasks_owner ON orch_tasks(owner_agent_id, status);
     CREATE INDEX orch_tasks_status ON orch_tasks(status);
     CREATE INDEX orch_tasks_goal ON orch_tasks(goal_id);
     CREATE INDEX orch_tasks_parent ON orch_tasks(parent_task_id);
     CREATE TABLE orch_task_state (task_id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
     CREATE TABLE orch_task_steps (seq INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT NOT NULL, step TEXT NOT NULL,
       output TEXT NOT NULL, at TEXT NOT NULL);
     CREATE INDEX orch_task_steps_task ON orch_task_steps(task_id, seq);
     CREATE TABLE orch_claims (resource TEXT PRIMARY KEY, task_id TEXT NOT NULL, agent_id TEXT NOT NULL, at TEXT NOT NULL);
     CREATE INDEX orch_claims_task ON orch_claims(task_id);`,
    `ALTER TABLE orch_tasks ADD COLUMN thread_id TEXT;
     UPDATE orch_tasks SET thread_id = json_extract(json, '$.threadId');
     CREATE INDEX orch_tasks_thread ON orch_tasks(thread_id, status);
     ALTER TABLE orch_task_steps ADD COLUMN run_id TEXT;`,
  ]);

  const parse = (r: TaskRow) => Task.parse(JSON.parse(r.json));

  return {
    put(task: Task): Task {
      const t = Task.parse(task);
      db.run(
        `INSERT INTO orch_tasks (id, owner_agent_id, status, goal_id, parent_task_id, thread_id, json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET owner_agent_id = excluded.owner_agent_id, status = excluded.status, goal_id = excluded.goal_id,
           parent_task_id = excluded.parent_task_id, thread_id = excluded.thread_id, json = excluded.json, updated_at = excluded.updated_at`,
        [t.id, t.ownerAgentId, t.status, t.goalId ?? null, t.parentTaskId ?? null, t.threadId ?? null, toJson(t), t.createdAt, t.updatedAt],
      );
      return t;
    },
    get(id: string): Task | undefined {
      const r = db.get<TaskRow>("SELECT json FROM orch_tasks WHERE id = ?", [id]);
      return r ? parse(r) : undefined;
    },
    list(filter: { agentId?: string; status?: Task["status"][]; goalId?: string; parentTaskId?: string } = {}, limit = 500): Task[] {
      const where: string[] = [];
      const params: string[] = [];
      if (filter.agentId) (where.push("owner_agent_id = ?"), params.push(filter.agentId));
      if (filter.goalId) (where.push("goal_id = ?"), params.push(filter.goalId));
      if (filter.parentTaskId) (where.push("parent_task_id = ?"), params.push(filter.parentTaskId));
      if (filter.status?.length) (where.push(`status IN (${filter.status.map(() => "?").join(",")})`), params.push(...filter.status));
      const sql = `SELECT json FROM orch_tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC LIMIT ${Math.max(1, Math.floor(limit))}`;
      return db.all<TaskRow>(sql, params).map(parse);
    },
    children(parentId: string): Task[] {
      return db.all<TaskRow>("SELECT json FROM orch_tasks WHERE parent_task_id = ? ORDER BY created_at ASC, rowid ASC", [parentId]).map(parse);
    },
    unfinished(): Task[] {
      return db.all<TaskRow>("SELECT json FROM orch_tasks WHERE status NOT IN ('done', 'failed', 'cancelled') ORDER BY created_at ASC, rowid ASC").map(parse);
    },
    /** The newest task of a thread that waits for the person's answer. */
    waitingInThread(threadId: string): Task | undefined {
      const r = db.get<TaskRow>("SELECT json FROM orch_tasks WHERE thread_id = ? AND status = 'waiting-user' ORDER BY updated_at DESC, rowid DESC LIMIT 1", [threadId]);
      return r ? parse(r) : undefined;
    },
    /** Spend of a task and every task below it, in USD. */
    treeCost(taskId: string): number {
      const r = db.get<{ cost: number | null }>(
        `WITH RECURSIVE sub(id) AS (SELECT ? UNION ALL SELECT t.id FROM orch_tasks t JOIN sub ON t.parent_task_id = sub.id)
         SELECT SUM(json_extract(t.json, '$.usage.costUsd')) AS cost FROM orch_tasks t JOIN sub ON t.id = sub.id`,
        [taskId],
      );
      return r?.cost ?? 0;
    },

    state(taskId: string): TaskState {
      const r = db.get<{ json: string }>("SELECT json FROM orch_task_state WHERE task_id = ?", [taskId]);
      return r ? { ...newState(taskId), ...fromJson<Partial<TaskState>>(r.json, {}) } : newState(taskId);
    },
    saveState(s: TaskState): TaskState {
      db.run(
        "INSERT INTO orch_task_state (task_id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
        [s.taskId, toJson(s), nowIso(now)],
      );
      return s;
    },
    /** Unfinished tasks whose job waits on `key`. */
    waitingOn(key: string): string[] {
      return db
        .all<{ task_id: string }>(
          `SELECT s.task_id FROM orch_task_state s JOIN orch_tasks t ON t.id = s.task_id
           WHERE json_extract(s.json, '$.waitingOn') = ? AND t.status NOT IN ('done', 'failed', 'cancelled')`,
          [key],
        )
        .map((r) => r.task_id);
    },

    recordStep(taskId: string, step: StepName, output: unknown, runId?: string): void {
      db.run("INSERT INTO orch_task_steps (task_id, step, output, at, run_id) VALUES (?, ?, ?, ?, ?)", [taskId, step, toJson(output), nowIso(now), runId ?? null]);
    },
    steps(taskId: string): TaskStepRecord[] {
      return db
        .all<{ task_id: string; step: string; output: string; at: string; run_id: string | null }>("SELECT * FROM orch_task_steps WHERE task_id = ? ORDER BY seq", [taskId])
        .map((r) => ({ taskId: r.task_id, step: r.step, ...(r.run_id ? { runId: r.run_id } : {}), output: fromJson(r.output, null), at: r.at }));
    },

    claimsOf(taskId: string): ClaimRow[] {
      return db
        .all<{ resource: string; task_id: string; agent_id: string; at: string }>("SELECT * FROM orch_claims WHERE task_id = ?", [taskId])
        .map((r) => ({ resource: r.resource, taskId: r.task_id, agentId: r.agent_id, at: r.at }));
    },
    claimHolder(resource: string): ClaimRow | undefined {
      const r = db.get<{ resource: string; task_id: string; agent_id: string; at: string }>("SELECT * FROM orch_claims WHERE resource = ?", [resource]);
      return r ? { resource: r.resource, taskId: r.task_id, agentId: r.agent_id, at: r.at } : undefined;
    },
    insertClaim(c: ClaimRow): void {
      db.run("INSERT INTO orch_claims (resource, task_id, agent_id, at) VALUES (?, ?, ?, ?) ON CONFLICT(resource) DO UPDATE SET task_id = excluded.task_id, agent_id = excluded.agent_id, at = excluded.at", [c.resource, c.taskId, c.agentId, c.at]);
    },
    releaseClaims(taskId: string): string[] {
      const held = db.all<{ resource: string }>("SELECT resource FROM orch_claims WHERE task_id = ?", [taskId]).map((r) => r.resource);
      db.run("DELETE FROM orch_claims WHERE task_id = ?", [taskId]);
      return held;
    },
    tx: <T>(fn: () => T): T => db.tx(fn),
  };
}

export type TaskStore = ReturnType<typeof createTaskStore>;
