import { Run, type ChatMessage, type Clock, type RunStatus } from "@teambot/contracts";
import { fromJson, toJson, type Db } from "@teambot/store";

export interface RunFilter {
  agentId?: string;
  taskId?: string;
  status?: RunStatus[];
  limit?: number;
}

const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 5000;

/**
 * Persisted runs (table "runs": the Run as JSON plus indexed agent, task, status and start columns), the transcript
 * of each run (kept apart so listing runs never parses conversations) and the CLI session ids to resume.
 */
export class RunStore {
  private readonly db: Db;
  private readonly now: Clock;

  constructor(db: Db, now: Clock) {
    this.db = db;
    this.now = now;
    db.migrate("engine", [
      `CREATE TABLE engine_run_state (run_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, task_id TEXT,
         report TEXT, transcript TEXT NOT NULL, updated_at TEXT NOT NULL);
       CREATE INDEX engine_run_state_agent ON engine_run_state(agent_id);
       CREATE INDEX engine_run_state_task ON engine_run_state(task_id);`,
      `CREATE TABLE engine_cli_sessions (agent_id TEXT NOT NULL, thread_id TEXT NOT NULL, driver_id TEXT NOT NULL,
         session_id TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (agent_id, thread_id, driver_id));`,
      `CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
       ALTER TABLE runs ADD COLUMN agent_id TEXT;
       ALTER TABLE runs ADD COLUMN task_id TEXT;
       ALTER TABLE runs ADD COLUMN status TEXT;
       ALTER TABLE runs ADD COLUMN started_at TEXT;
       UPDATE runs SET agent_id = json_extract(json, '$.agentId'), task_id = json_extract(json, '$.taskId'),
         status = json_extract(json, '$.status'), started_at = json_extract(json, '$.startedAt');
       CREATE INDEX runs_agent ON runs(agent_id, started_at);
       CREATE INDEX runs_task ON runs(task_id, started_at);
       CREATE INDEX runs_status ON runs(status);
       CREATE INDEX runs_started ON runs(started_at);
       ALTER TABLE engine_run_state DROP COLUMN report;`,
    ]);
  }

  putRun(run: Run): Run {
    const valid = Run.parse(run);
    this.db.run(
      `INSERT INTO runs (id, json, updated_at, agent_id, task_id, status, started_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at, agent_id = excluded.agent_id,
         task_id = excluded.task_id, status = excluded.status, started_at = excluded.started_at`,
      [valid.id, toJson(valid), this.now().toISOString(), valid.agentId, valid.taskId ?? null, valid.status, valid.startedAt],
    );
    return valid;
  }

  getRun(id: string): Run | undefined {
    const row = this.db.get<{ json: string }>("SELECT json FROM runs WHERE id = ?", [id]);
    return row ? Run.parse(JSON.parse(row.json)) : undefined;
  }

  /** Newest first. */
  list(filter: RunFilter = {}): Run[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (filter.agentId) {
      where.push("agent_id = ?");
      params.push(filter.agentId);
    }
    if (filter.taskId) {
      where.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.status) {
      if (!filter.status.length) return [];
      where.push(`status IN (${filter.status.map(() => "?").join(", ")})`);
      params.push(...filter.status);
    }
    const limit = Math.min(Math.max(1, Math.floor(filter.limit ?? DEFAULT_LIST_LIMIT)), MAX_LIST_LIMIT);
    const sql = `SELECT json FROM runs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY started_at DESC, rowid DESC LIMIT ?`;
    return this.db.all<{ json: string }>(sql, [...params, limit]).map((r) => Run.parse(JSON.parse(r.json)));
  }

  /** The newest earlier run of a task, if any. */
  previousForTask(taskId: string, beforeRunId: string): Run | undefined {
    const row = this.db.get<{ json: string }>(
      "SELECT json FROM runs WHERE task_id = ? AND id <> ? ORDER BY started_at DESC, rowid DESC LIMIT 1",
      [taskId, beforeRunId],
    );
    return row ? Run.parse(JSON.parse(row.json)) : undefined;
  }

  saveTranscript(run: Run, transcript: ChatMessage[]): void {
    this.db.run(
      `INSERT INTO engine_run_state (run_id, agent_id, task_id, transcript, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET transcript = excluded.transcript, updated_at = excluded.updated_at`,
      [run.id, run.agentId, run.taskId ?? null, toJson(transcript), this.now().toISOString()],
    );
  }

  transcript(runId: string): ChatMessage[] {
    const row = this.db.get<{ transcript: string }>("SELECT transcript FROM engine_run_state WHERE run_id = ?", [runId]);
    return row ? fromJson<ChatMessage[]>(row.transcript, []) : [];
  }

  /** CLI session per agent + conversation key (a thread id, or "task:<id>") + driver. */
  cliSession(agentId: string, key: string, driverId: string): string | undefined {
    return this.db.get<{ session_id: string }>(
      "SELECT session_id FROM engine_cli_sessions WHERE agent_id = ? AND thread_id = ? AND driver_id = ?",
      [agentId, key, driverId],
    )?.session_id;
  }

  saveCliSession(agentId: string, key: string, driverId: string, sessionId: string): void {
    this.db.run(
      `INSERT INTO engine_cli_sessions (agent_id, thread_id, driver_id, session_id, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, thread_id, driver_id) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`,
      [agentId, key, driverId, sessionId, this.now().toISOString()],
    );
  }
}
