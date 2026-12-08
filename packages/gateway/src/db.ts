import type { Db } from "@teambot/store";

/** Tables owned by @teambot/gateway. Secrets (pairing codes, device tokens) are stored as SHA-256 hashes only. */
const MIGRATIONS = [
  `CREATE TABLE gateway_pairing_codes (
     code_hash TEXT PRIMARY KEY, purpose TEXT NOT NULL, role TEXT NOT NULL,
     created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT, cancelled INTEGER NOT NULL DEFAULT 0);
   CREATE TABLE gateway_devices (
     id TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT NOT NULL, push_token TEXT,
     token_hash TEXT NOT NULL UNIQUE, paired_at TEXT NOT NULL, last_seen_at TEXT,
     revoked INTEGER NOT NULL DEFAULT 0, revoked_at TEXT);
   CREATE TABLE gateway_senders (
     channel TEXT NOT NULL, sender_id TEXT NOT NULL, reply_to TEXT NOT NULL, display_name TEXT,
     role TEXT NOT NULL, paired_at TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, thread_id TEXT,
     PRIMARY KEY (channel, sender_id));
   CREATE INDEX gateway_senders_thread ON gateway_senders(thread_id);
   CREATE TABLE gateway_actions (
     token TEXT PRIMARY KEY, action_id TEXT NOT NULL, label TEXT NOT NULL, channel TEXT NOT NULL,
     chat_id TEXT NOT NULL, message_ref TEXT, text TEXT NOT NULL, group_key TEXT,
     created_at TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, note TEXT);
   CREATE INDEX gateway_actions_group ON gateway_actions(group_key);
   CREATE TABLE gateway_state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
   CREATE TABLE gateway_summary (
     id TEXT PRIMARY KEY, at TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, priority TEXT NOT NULL,
     reason TEXT NOT NULL, link TEXT, delivered_at TEXT);
   CREATE TABLE gateway_deferred (id TEXT PRIMARY KEY, at TEXT NOT NULL, deliver_after TEXT NOT NULL, json TEXT NOT NULL);`,
];

export function migrate(db: Db): void {
  db.migrate("gateway", MIGRATIONS);
}

export function getState(db: Db, key: string): string | undefined {
  return db.get<{ value: string }>("SELECT value FROM gateway_state WHERE key = ?", [key])?.value;
}

export function deleteState(db: Db, key: string): void {
  db.run("DELETE FROM gateway_state WHERE key = ?", [key]);
}

export function setState(db: Db, key: string, value: string): void {
  db.run("INSERT INTO gateway_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [key, value]);
}
