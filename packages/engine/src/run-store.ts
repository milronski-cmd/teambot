import { Run, type ChatMessage } from "@teambot/contracts";
import { DocTable, fromJson, toJson, type Db } from "@teambot/store";
import type { TaskReport } from "./types.ts";

/** Run records (DocTable "runs") plus the engine's own run state: report, transcript, CLI sessions. */
export class RunStore {
  private readonly db: Db;
  readonly runs: DocTable<Run>;

  constructor(db: Db) {
    this.db = db;
    this.runs = new DocTable<Run>(db, "runs", (v) => Run.parse(v));
    db.migrate("engine", [
      `CREATE TABLE engine_run_state (run_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, task_id TEXT,
         report TEXT, transcript TEXT NOT NULL, updated_at TEXT NOT NULL);
       CREATE INDEX engine_run_state_agent ON engine_run_state(agent_id);
       CREATE INDEX engine_run_state_task ON engine_run_state(task_id);`,
      `CREATE TABLE engine_cli_sessions (agent_id TEXT NOT NULL, thread_id TEXT NOT NULL, driver_id TEXT NOT NULL,
         session_id TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (agent_id, thread_id, driver_id));`,
    ]);
  }

  putRun(run: Run): Run {
    return this.runs.put(run);
  }

  getRun(id: string): Run | undefined {
    return this.runs.get(id);
  }

  listRuns(): Run[] {
    return this.runs.all();
  }

  saveState(run: Run, report: TaskReport | undefined, transcript: ChatMessage[]): void {
    this.db.run(
      `INSERT INTO engine_run_state (run_id, agent_id, task_id, report, transcript, updated_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET report = excluded.report, transcript = excluded.transcript, updated_at = excluded.updated_at`,
      [run.id, run.agentId, run.taskId ?? null, report ? toJson(report) : null, toJson(transcript), new Date().toISOString()],
    );
  }

  report(runId: string): TaskReport | undefined {
    const row = this.db.get<{ report: string | null }>("SELECT report FROM engine_run_state WHERE run_id = ?", [runId]);
    return row?.report ? fromJson<TaskReport | undefined>(row.report, undefined) : undefined;
  }

  transcript(runId: string): ChatMessage[] {
    const row = this.db.get<{ transcript: string }>("SELECT transcript FROM engine_run_state WHERE run_id = ?", [runId]);
    return row ? fromJson<ChatMessage[]>(row.transcript, []) : [];
  }

  cliSession(agentId: string, threadId: string, driverId: string): string | undefined {
    return this.db.get<{ session_id: string }>(
      "SELECT session_id FROM engine_cli_sessions WHERE agent_id = ? AND thread_id = ? AND driver_id = ?",
      [agentId, threadId, driverId],
    )?.session_id;
  }

  saveCliSession(agentId: string, threadId: string, driverId: string, sessionId: string): void {
    this.db.run(
      `INSERT INTO engine_cli_sessions (agent_id, thread_id, driver_id, session_id, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, thread_id, driver_id) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at`,
      [agentId, threadId, driverId, sessionId, new Date().toISOString()],
    );
  }
}
