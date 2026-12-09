/** SQLite migrations for the "memory" namespace. Markdown files stay the source of truth for profile/core. */
export const MIGRATIONS: string[] = [
  `CREATE TABLE memory_items (
     rid INTEGER PRIMARY KEY,
     id TEXT NOT NULL UNIQUE,
     kind TEXT NOT NULL,
     scope_level TEXT NOT NULL,
     agent_id TEXT,
     team_id TEXT,
     project_id TEXT,
     content TEXT NOT NULL,
     content_hash TEXT NOT NULL,
     text_hash TEXT NOT NULL,
     json TEXT NOT NULL,
     valid_until TEXT,
     superseded_by TEXT,
     pinned INTEGER NOT NULL DEFAULT 0,
     untrusted INTEGER NOT NULL DEFAULT 0,
     file TEXT,
     position REAL,
     created_at TEXT NOT NULL,
     updated_at TEXT NOT NULL,
     last_used_at TEXT,
     use_count INTEGER NOT NULL DEFAULT 0
   );
   CREATE INDEX memory_items_kind ON memory_items(kind);
   CREATE INDEX memory_items_scope ON memory_items(scope_level, agent_id, team_id);
   CREATE INDEX memory_items_file ON memory_items(file);
   CREATE INDEX memory_items_hash ON memory_items(content_hash);
   CREATE VIRTUAL TABLE memory_fts USING fts5(title, content, tags, tokenize = 'unicode61 remove_diacritics 2');
   CREATE TABLE memory_vectors (
     rid INTEGER PRIMARY KEY REFERENCES memory_items(rid) ON DELETE CASCADE,
     model TEXT NOT NULL,
     dim INTEGER NOT NULL,
     text_hash TEXT NOT NULL,
     vec BLOB NOT NULL
   );
   CREATE TABLE memory_entities (
     id TEXT PRIMARY KEY,
     type TEXT NOT NULL,
     name TEXT NOT NULL,
     norm TEXT NOT NULL,
     json TEXT NOT NULL,
     updated_at TEXT NOT NULL
   );
   CREATE INDEX memory_entities_norm ON memory_entities(norm);
   CREATE TABLE memory_item_entities (
     rid INTEGER NOT NULL REFERENCES memory_items(rid) ON DELETE CASCADE,
     entity_id TEXT NOT NULL,
     PRIMARY KEY (rid, entity_id)
   );
   CREATE INDEX memory_item_entities_entity ON memory_item_entities(entity_id);
   CREATE TABLE memory_journal (
     seq INTEGER PRIMARY KEY,
     id TEXT NOT NULL UNIQUE,
     op TEXT NOT NULL,
     item_id TEXT NOT NULL,
     before_json TEXT,
     after_json TEXT,
     actor TEXT NOT NULL,
     at TEXT NOT NULL,
     undone INTEGER NOT NULL DEFAULT 0,
     batch TEXT
   );
   CREATE INDEX memory_journal_item ON memory_journal(item_id);
   CREATE INDEX memory_journal_batch ON memory_journal(batch);
   CREATE TABLE memory_forgotten (hash TEXT PRIMARY KEY, at TEXT NOT NULL);
   CREATE TABLE memory_files (path TEXT PRIMARY KEY, hash TEXT NOT NULL, synced_at TEXT NOT NULL);`,
  // use_days: distinct UTC days with a recall (promotion gate). auto: entity created implicitly (capture, a name in
  // entityIds, an entity item) rather than by the person; orphaned auto entities are pruned.
  `ALTER TABLE memory_items ADD COLUMN use_days INTEGER NOT NULL DEFAULT 0;
   UPDATE memory_items SET use_days = 1 WHERE use_count > 0;
   ALTER TABLE memory_entities ADD COLUMN auto INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX memory_journal_at ON memory_journal(at);`,
];
