import type { Db } from "@teambot/store";

export const MIGRATIONS = [
  `CREATE TABLE skills (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
   CREATE TABLE skill_versions (
     skill_id TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL, content_hash TEXT NOT NULL,
     status TEXT NOT NULL, author TEXT NOT NULL, rationale TEXT NOT NULL DEFAULT '',
     created_at TEXT NOT NULL, decided_at TEXT, note TEXT,
     PRIMARY KEY (skill_id, version));
   CREATE TABLE skill_loads (
     run_id TEXT NOT NULL, skill_id TEXT NOT NULL, version TEXT NOT NULL, at TEXT NOT NULL,
     PRIMARY KEY (run_id, skill_id));
   CREATE INDEX skill_loads_skill ON skill_loads(skill_id, version);
   CREATE TABLE skill_run_outcomes (run_id TEXT PRIMARY KEY, succeeded INTEGER NOT NULL, at TEXT NOT NULL);
   CREATE TABLE skill_feedback (
     id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, version TEXT NOT NULL, run_id TEXT NOT NULL,
     agent_id TEXT NOT NULL, verdict TEXT NOT NULL, reason TEXT NOT NULL, at TEXT NOT NULL);
   CREATE INDEX skill_feedback_skill ON skill_feedback(skill_id, version);
   CREATE TABLE skill_embeddings (
     text_hash TEXT NOT NULL, model TEXT NOT NULL, chunk INTEGER NOT NULL, vector TEXT NOT NULL,
     PRIMARY KEY (text_hash, model, chunk));
   CREATE TABLE skill_scans (skill_id TEXT NOT NULL, json TEXT NOT NULL, scanned_at TEXT NOT NULL);
   CREATE INDEX skill_scans_skill ON skill_scans(skill_id, scanned_at);
   CREATE TABLE skill_proposals (
     id TEXT PRIMARY KEY, kind TEXT NOT NULL, skill_ids TEXT NOT NULL, pair_key TEXT NOT NULL,
     reason TEXT NOT NULL, evidence TEXT NOT NULL, status TEXT NOT NULL, note TEXT,
     created_at TEXT NOT NULL, decided_at TEXT);
   CREATE INDEX skill_proposals_pair ON skill_proposals(kind, pair_key);`,
  // Support files (references/, scripts/, ...) per version, content-addressed so unchanged files are stored once.
  `ALTER TABLE skill_versions ADD COLUMN has_files INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE skill_blobs (hash TEXT PRIMARY KEY, content BLOB NOT NULL);
   CREATE TABLE skill_version_files (
     skill_id TEXT NOT NULL, version INTEGER NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL,
     PRIMARY KEY (skill_id, version, path));
   CREATE INDEX skill_loads_at ON skill_loads(at);
   CREATE INDEX skill_feedback_run ON skill_feedback(skill_id, version, at);`,
];

export type VersionStatus = "active" | "superseded" | "shadow" | "proposed" | "rejected" | "rolled-back" | "replaced";

export interface VersionRow {
  skill_id: string;
  version: number;
  content: string;
  content_hash: string;
  status: VersionStatus;
  author: string;
  rationale: string;
  created_at: string;
  decided_at: string | null;
  note: string | null;
  has_files: number;
}

export interface ProposalRow {
  id: string;
  kind: string;
  skill_ids: string;
  pair_key: string;
  reason: string;
  evidence: string;
  status: string;
  note: string | null;
  created_at: string;
  decided_at: string | null;
}

export function migrate(db: Db): void {
  db.migrate("skills", MIGRATIONS);
}
