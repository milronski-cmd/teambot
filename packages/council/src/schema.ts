import type { Db } from "@teambot/store";

/** One migration list for the whole package: council and ledger share the "council" namespace. */
export function migrate(db: Db): void {
  db.migrate("council", [
    `CREATE TABLE council_decisions (
       id TEXT PRIMARY KEY,
       proposal_id TEXT NOT NULL,
       agent_id TEXT NOT NULL,
       task_id TEXT,
       status TEXT NOT NULL,
       approval_id TEXT,
       proposal TEXT NOT NULL,
       critique TEXT NOT NULL,
       decision TEXT NOT NULL,
       warnings TEXT NOT NULL DEFAULT '[]',
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     );
     CREATE INDEX council_decisions_status ON council_decisions(status, created_at);
     CREATE INDEX council_decisions_approval ON council_decisions(approval_id);
     CREATE TABLE change_records (
       id TEXT PRIMARY KEY,
       agent_id TEXT NOT NULL,
       resource TEXT NOT NULL,
       kind TEXT NOT NULL,
       status TEXT NOT NULL,
       rejection_code TEXT,
       necessity TEXT,
       applied_at TEXT,
       cooldown_until TEXT,
       measure_job_id TEXT,
       rollback_task_id TEXT,
       lesson_memory_id TEXT,
       json TEXT NOT NULL,
       created_at TEXT NOT NULL,
       updated_at TEXT NOT NULL
     );
     CREATE INDEX change_records_resource ON change_records(resource, kind, applied_at);
     CREATE INDEX change_records_agent ON change_records(agent_id, created_at);`,
  ]);
}
