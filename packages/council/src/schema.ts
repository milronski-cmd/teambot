import type { Db } from "@teambot/store";

export const DEFAULT_LIST_LIMIT = 100;
export const MAX_LIST_LIMIT = 1000;

/** Row limit for list queries: default 100, at most 1000. */
export function listLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIST_LIMIT;
  return Math.min(MAX_LIST_LIMIT, Math.max(1, Math.floor(limit)));
}

/** One migration list for the whole package: council and ledger share the "council" namespace. */
export const MIGRATIONS: readonly string[] = [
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
  // v2: question/kind lookups for the critic's history, verdict for stats, a logical order of creation and
  // application (authorize: "applied after this record was created" must not depend on clock resolution),
  // the measurement task that may call change_evaluate.
  `ALTER TABLE council_decisions ADD COLUMN kind TEXT;
   ALTER TABLE council_decisions ADD COLUMN question_key TEXT;
   UPDATE council_decisions SET kind = json_extract(proposal, '$.kind'),
     question_key = lower(trim(json_extract(proposal, '$.question')));
   CREATE INDEX council_decisions_created ON council_decisions(created_at);
   CREATE INDEX council_decisions_question ON council_decisions(question_key, created_at);
   CREATE INDEX council_decisions_agent_kind ON council_decisions(agent_id, kind, created_at);
   ALTER TABLE change_records ADD COLUMN verdict TEXT;
   ALTER TABLE change_records ADD COLUMN created_seq INTEGER;
   ALTER TABLE change_records ADD COLUMN applied_seq INTEGER;
   ALTER TABLE change_records ADD COLUMN measure_task_id TEXT;
   UPDATE change_records SET created_seq = rowid, verdict = json_extract(json, '$.verdict');
   UPDATE change_records SET applied_seq = (SELECT COALESCE(MAX(rowid), 0) FROM change_records) + rowid WHERE applied_at IS NOT NULL;
   CREATE INDEX change_records_status ON change_records(status, created_at);
   CREATE INDEX change_records_created ON change_records(created_at);
   CREATE INDEX change_records_created_seq ON change_records(created_seq);
   CREATE INDEX change_records_applied_seq ON change_records(resource, kind, applied_seq);
   CREATE INDEX change_records_applied_order ON change_records(applied_seq);`,
];

export function migrate(db: Db): void {
  db.migrate("council", [...MIGRATIONS]);
}
