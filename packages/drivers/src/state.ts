import { createHash } from "node:crypto";
import type { Db } from "@teambot/store";
import type { UsageWindow } from "./types.ts";

export const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** A session unused this long is forgotten (its prompt cache expired long ago; Claude Code deletes transcripts after 30 days). */
const SESSION_TTL_MS = 30 * 24 * 3_600_000;
const PRUNE_EVERY_MS = 3_600_000;
const MEMORY_MAX_SESSIONS = 1_000;

interface SessionRow {
  /** The system prompt the session started with: its cached prefix. Never changed for the session's lifetime. */
  prefix: string;
  /** Hash of the instructions last delivered (prefix or a later update note). */
  currentHash: string;
}

/**
 * What drivers must remember between runs: each CLI session's stable prefix, and the last subscription usage windows
 * a CLI reported. Persisted in the Db when one is given (survives restarts), otherwise kept in memory.
 */
export class DriverState {
  private db: Db | undefined;
  private sessions = new Map<string, SessionRow>();
  private windowsMem = new Map<string, UsageWindow[]>();
  private prunedAt = 0;

  constructor(db?: Db) {
    this.db = db;
    db?.migrate("drivers", [
      `CREATE TABLE drivers_sessions (driver TEXT NOT NULL, session_id TEXT NOT NULL, prefix TEXT NOT NULL,
         current_hash TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (driver, session_id));
       CREATE TABLE drivers_usage_windows (driver TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);`,
    ]);
  }

  session(driver: string, sessionId: string): SessionRow | undefined {
    if (!this.db) return this.sessions.get(`${driver}\u0000${sessionId}`);
    const row = this.db.get<{ prefix: string; current_hash: string }>(
      "SELECT prefix, current_hash FROM drivers_sessions WHERE driver = ? AND session_id = ?",
      [driver, sessionId],
    );
    return row ? { prefix: row.prefix, currentHash: row.current_hash } : undefined;
  }

  saveSession(driver: string, sessionId: string, row: SessionRow): void {
    if (!this.db) {
      const key = `${driver}\u0000${sessionId}`;
      this.sessions.delete(key);
      this.sessions.set(key, row);
      for (const old of this.sessions.keys()) {
        if (this.sessions.size <= MEMORY_MAX_SESSIONS) break;
        this.sessions.delete(old);
      }
      return;
    }
    const now = Date.now();
    if (now - this.prunedAt > PRUNE_EVERY_MS) {
      this.prunedAt = now;
      this.db.run("DELETE FROM drivers_sessions WHERE updated_at < ?", [new Date(now - SESSION_TTL_MS).toISOString()]);
    }
    this.db.run(
      `INSERT INTO drivers_sessions (driver, session_id, prefix, current_hash, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(driver, session_id) DO UPDATE SET current_hash = excluded.current_hash, updated_at = excluded.updated_at`,
      [driver, sessionId, row.prefix, row.currentHash, new Date().toISOString()],
    );
  }

  /** After a compaction only the system prompt survives: the next changed instructions must be delivered again. */
  resetCurrent(driver: string, sessionId: string): void {
    const row = this.session(driver, sessionId);
    if (row) this.saveSession(driver, sessionId, { prefix: row.prefix, currentHash: sha256(row.prefix) });
  }

  windows(driver: string): UsageWindow[] | undefined {
    if (!this.db) return this.windowsMem.get(driver);
    const row = this.db.get<{ json: string }>("SELECT json FROM drivers_usage_windows WHERE driver = ?", [driver]);
    if (!row) return undefined;
    try {
      return JSON.parse(row.json) as UsageWindow[];
    } catch {
      return undefined;
    }
  }

  /** Merges windows by name: a CLI often reports one window per event. */
  mergeWindows(driver: string, update: UsageWindow[]): void {
    const merged = new Map((this.windows(driver) ?? []).map((w) => [w.name, w]));
    for (const w of update) merged.set(w.name, w);
    const list = [...merged.values()].sort((a, b) => a.name.localeCompare(b.name));
    if (!this.db) {
      this.windowsMem.set(driver, list);
      return;
    }
    this.db.run(
      `INSERT INTO drivers_usage_windows (driver, json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(driver) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`,
      [driver, JSON.stringify(list), new Date().toISOString()],
    );
  }
}
