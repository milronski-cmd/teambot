import { nowIso, Task, type Run, type TaskStep } from "@teambot/contracts";
import { fromJson, toJson, type Db } from "@teambot/store";
import type { Understanding, WorkOutput } from "./schemas.ts";

export const TERMINAL: ReadonlySet<Task["status"]> = new Set(["done", "failed", "cancelled"]);
export const isTerminal = (t: Task): boolean => TERMINAL.has(t.status);

/** Rungs of the stuck ladder, in order. */
export const LADDER = ["retry", "other-approach", "ask-colleague", "ask-user"] as const;
export type LadderRung = (typeof LADDER)[number];

/** Orchestrator-private progress of a task; the job handler re-reads it on every (re)start. */
export interface TaskState {
  taskId: string;
  /** Bumped on every enqueue; a job whose payload carries an older gen exits at once. */
  gen: number;
  understanding?: Understanding;
  /** Turns run so far (all kinds). */
  attempts: number;
  /** Number of stuck-ladder rungs climbed since the last progress. */
  ladder: number;
  lastFailure?: string;
  reworkDone: boolean;
  delegationRounds: number;
  /** Lines for the next turn: verification gaps, subtask results, advice, the user's answer. */
  feedback: string[];
  output?: WorkOutput;
  /** Hashes of earlier outputs, for loop detection. */
  seen: string[];
  subtaskIds: string[];
  consultTaskId?: string;
  question?: string;
  answer?: string;
  waitingOn?: string;
  currentRunId?: string;
  /** Final run of a turn that returned early (waiting for approval), stored when run.finished arrives. */
  awaitedRun?: Run & { output?: string };
  /** The last output had no JSON block and no model could extract one. */
  unstructured?: boolean;
  /** Set when a job starts and during a turn; a job that never started has heartbeatAt < queuedAt. */
  heartbeatAt?: string;
  queuedAt?: string;
  threadId?: string;
}

export const newState = (taskId: string): TaskState => ({
  taskId, gen: 0, attempts: 0, ladder: 0, reworkDone: false, delegationRounds: 0, feedback: [], seen: [], subtaskIds: [],
});

export interface StepRecord {
  taskId: string;
  step: TaskStep | `ladder:${LadderRung}` | "rework";
  output: unknown;
  at: string;
}

export interface ClaimRow {
  resource: string;
  taskId: string;
  agentId: string;
  at: string;
}

type TaskRow = { json: string };

export function createTaskStore(db: Db) {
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
  ]);

  const parse = (r: TaskRow) => Task.parse(JSON.parse(r.json));

  return {
    put(task: Task): Task {
      const t = Task.parse(task);
      db.run(
        `INSERT INTO orch_tasks (id, owner_agent_id, status, goal_id, parent_task_id, json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET owner_agent_id = excluded.owner_agent_id, status = excluded.status, goal_id = excluded.goal_id,
           parent_task_id = excluded.parent_task_id, json = excluded.json, updated_at = excluded.updated_at`,
        [t.id, t.ownerAgentId, t.status, t.goalId ?? null, t.parentTaskId ?? null, toJson(t), t.createdAt, t.updatedAt],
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
      const sql = `SELECT json FROM orch_tasks ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC LIMIT ${Math.max(1, Math.floor(limit))}`;
      return db.all<TaskRow>(sql, params).map(parse);
    },
    children(parentId: string): Task[] {
      return db.all<TaskRow>("SELECT json FROM orch_tasks WHERE parent_task_id = ? ORDER BY created_at ASC", [parentId]).map(parse);
    },
    unfinished(): Task[] {
      return db.all<TaskRow>("SELECT json FROM orch_tasks WHERE status NOT IN ('done', 'failed', 'cancelled') ORDER BY created_at ASC").map(parse);
    },

    state(taskId: string): TaskState {
      const r = db.get<{ json: string }>("SELECT json FROM orch_task_state WHERE task_id = ?", [taskId]);
      return r ? { ...newState(taskId), ...fromJson<Partial<TaskState>>(r.json, {}) } : newState(taskId);
    },
    saveState(s: TaskState): TaskState {
      db.run(
        "INSERT INTO orch_task_state (task_id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
        [s.taskId, toJson(s), nowIso()],
      );
      return s;
    },

    recordStep(taskId: string, step: StepRecord["step"], output: unknown): void {
      db.run("INSERT INTO orch_task_steps (task_id, step, output, at) VALUES (?, ?, ?, ?)", [taskId, step, toJson(output), nowIso()]);
    },
    steps(taskId: string): StepRecord[] {
      return db
        .all<{ task_id: string; step: string; output: string; at: string }>("SELECT * FROM orch_task_steps WHERE task_id = ? ORDER BY seq", [taskId])
        .map((r) => ({ taskId: r.task_id, step: r.step as StepRecord["step"], output: fromJson(r.output, null), at: r.at }));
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
