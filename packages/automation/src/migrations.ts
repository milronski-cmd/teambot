export const MIGRATIONS: string[] = [
  `CREATE TABLE automation_jobs (
     id TEXT PRIMARY KEY,
     queue TEXT NOT NULL,
     kind TEXT NOT NULL,
     agent_id TEXT,
     routine_id TEXT,
     payload TEXT NOT NULL,
     status TEXT NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     max_attempts INTEGER NOT NULL DEFAULT 3,
     run_at TEXT NOT NULL,
     lease_until TEXT,
     lease_owner TEXT,
     wait_for TEXT,
     last_error TEXT,
     result TEXT,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     finished_at TEXT,
     seq INTEGER NOT NULL
   );
   CREATE INDEX automation_jobs_due ON automation_jobs(status, run_at, seq);
   CREATE INDEX automation_jobs_wait ON automation_jobs(wait_for);
   CREATE INDEX automation_jobs_queue ON automation_jobs(queue, status);
   CREATE INDEX automation_jobs_agent ON automation_jobs(agent_id, status);
   CREATE INDEX automation_jobs_routine ON automation_jobs(routine_id, status);

   CREATE TABLE automation_signals (id INTEGER PRIMARY KEY AUTOINCREMENT, on_key TEXT NOT NULL, data TEXT, at TEXT NOT NULL);
   CREATE INDEX automation_signals_key ON automation_signals(on_key);

   CREATE TABLE automation_pauses (scope TEXT NOT NULL, key TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY (scope, key));

   CREATE TABLE automation_routines (id TEXT PRIMARY KEY, json TEXT NOT NULL, next_run_at TEXT, updated_at TEXT NOT NULL);
   CREATE INDEX automation_routines_next ON automation_routines(next_run_at);

   CREATE TABLE automation_watch_state (routine_id TEXT PRIMARY KEY, state TEXT NOT NULL, next_poll_at TEXT, updated_at TEXT NOT NULL);

   CREATE TABLE automation_summary (id TEXT PRIMARY KEY, at TEXT NOT NULL, routine_id TEXT, agent_id TEXT, kind TEXT NOT NULL, data TEXT NOT NULL);
   CREATE INDEX automation_summary_at ON automation_summary(at);
   CREATE INDEX automation_summary_routine ON automation_summary(routine_id, at);

   CREATE TABLE automation_deliveries (key TEXT PRIMARY KEY, at TEXT NOT NULL);`,
  // Signal keys are single-use: a delivered key stays known (delivered_at) so a repeated signal is ignored.
  `ALTER TABLE automation_signals ADD COLUMN delivered_at TEXT;
   CREATE INDEX automation_jobs_finished ON automation_jobs(status, finished_at);`,
];
