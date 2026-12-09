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
  `CREATE TABLE gateway_hits (key TEXT NOT NULL, at INTEGER NOT NULL, until INTEGER NOT NULL);
   CREATE INDEX gateway_hits_key ON gateway_hits(key, at);
   CREATE INDEX gateway_hits_until ON gateway_hits(until);
   CREATE TABLE gateway_held (id TEXT PRIMARY KEY, at TEXT NOT NULL, approval_id TEXT, json TEXT NOT NULL);`,
];

export function migrate(db: Db): void {
  db.migrate("gateway", MIGRATIONS);
}

export const ACTIONS_KEEP_MS = 30 * 86_400_000;
export const SUMMARY_KEEP_MS = 30 * 86_400_000;
export const HOLD_MS = 30 * 60_000;

/**
 * Drops rows nobody needs any more: decided or stale buttons (30 days), expired rate-limit hits, pairing codes
 * expired over a day ago, delivered summary items (30 days) and held alerts past their hold time. Runs at gateway
 * start and in the daily summary job, so a long-running engine stays bounded.
 */
export function housekeeping(db: Db, nowMs: number): void {
  const iso = (ms: number) => new Date(ms).toISOString();
  db.tx(() => {
    db.run("DELETE FROM gateway_actions WHERE created_at < ?", [iso(nowMs - ACTIONS_KEEP_MS)]);
    db.run("DELETE FROM gateway_hits WHERE until < ?", [nowMs]);
    db.run("DELETE FROM gateway_pairing_codes WHERE expires_at < ?", [iso(nowMs - 86_400_000)]);
    db.run("DELETE FROM gateway_summary WHERE at < ? OR (delivered_at IS NOT NULL AND delivered_at < ?)", [iso(nowMs - SUMMARY_KEEP_MS), iso(nowMs - SUMMARY_KEEP_MS)]);
    db.run("DELETE FROM gateway_held WHERE at < ?", [iso(nowMs - HOLD_MS)]);
  });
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
