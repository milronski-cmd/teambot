import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type Row = Record<string, unknown>;
export type Params = SQLInputValue[] | Record<string, SQLInputValue>;

/**
 * Thin wrapper over node:sqlite (WAL). One file per installation (default ~/.teambot/teambot.db).
 * Each package owns its own tables and registers migrations under its own namespace.
 */
export class Db {
  readonly raw: DatabaseSync;
  readonly path: string;

  constructor(path: string) {
    this.path = path;
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.raw = new DatabaseSync(path, { allowExtension: true });
    this.raw.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.raw.exec("CREATE TABLE IF NOT EXISTS _migrations (ns TEXT NOT NULL, version INTEGER NOT NULL, applied_at TEXT NOT NULL, PRIMARY KEY (ns, version))");
  }

  static memory(): Db {
    return new Db(":memory:");
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  run(sql: string, params: Params = []): { changes: number; lastInsertRowid: number } {
    const st = this.raw.prepare(sql);
    const res = Array.isArray(params) ? st.run(...params) : st.run(params);
    return { changes: Number(res.changes), lastInsertRowid: Number(res.lastInsertRowid) };
  }

  get<T = Row>(sql: string, params: Params = []): T | undefined {
    const st = this.raw.prepare(sql);
    return (Array.isArray(params) ? st.get(...params) : st.get(params)) as T | undefined;
  }

  all<T = Row>(sql: string, params: Params = []): T[] {
    const st = this.raw.prepare(sql);
    return (Array.isArray(params) ? st.all(...params) : st.all(params)) as T[];
  }

  /** Runs fn in a transaction (nested calls use savepoints). */
  tx<T>(fn: () => T): T {
    const name = `sp_${++this.depth}`;
    this.raw.exec(`SAVEPOINT ${name}`);
    try {
      const out = fn();
      this.raw.exec(`RELEASE ${name}`);
      return out;
    } catch (err) {
      this.raw.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      throw err;
    } finally {
      this.depth--;
    }
  }
  private depth = 0;

  /** Applies migrations for a namespace in order; each runs once. */
  migrate(ns: string, migrations: string[]): void {
    const done = new Set(this.all<{ version: number }>("SELECT version FROM _migrations WHERE ns = ?", [ns]).map((r) => r.version));
    migrations.forEach((sql, i) => {
      const version = i + 1;
      if (done.has(version)) return;
      this.tx(() => {
        this.raw.exec(sql);
        this.run("INSERT INTO _migrations (ns, version, applied_at) VALUES (?, ?, ?)", [ns, version, new Date().toISOString()]);
      });
    });
  }

  close(): void {
    this.raw.close();
  }
}

/** JSON column helpers. */
export const toJson = (v: unknown): string => JSON.stringify(v ?? null);
export const fromJson = <T>(v: unknown, fallback: T): T => {
  if (typeof v !== "string") return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
};

/**
 * Generic document table for entities stored as validated JSON (agents, tasks, goals, …):
 * id, kind, json, updated_at, plus optional indexed columns the owner adds itself.
 */
export class DocTable<T extends { id: string }> {
  private db: Db;
  private table: string;
  private parse: (v: unknown) => T;

  constructor(db: Db, table: string, parse: (v: unknown) => T) {
    this.db = db;
    this.table = table;
    this.parse = parse;
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  }
  put(doc: T): T {
    const valid = this.parse(doc);
    this.db.run(`INSERT INTO ${this.table} (id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at`, [valid.id, toJson(valid), new Date().toISOString()]);
    return valid;
  }
  get(id: string): T | undefined {
    const row = this.db.get<{ json: string }>(`SELECT json FROM ${this.table} WHERE id = ?`, [id]);
    return row ? this.parse(JSON.parse(row.json)) : undefined;
  }
  all(): T[] {
    return this.db.all<{ json: string }>(`SELECT json FROM ${this.table} ORDER BY updated_at DESC`).map((r) => this.parse(JSON.parse(r.json)));
  }
  delete(id: string): boolean {
    return this.db.run(`DELETE FROM ${this.table} WHERE id = ?`, [id]).changes > 0;
  }
}
