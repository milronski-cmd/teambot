import type { Db } from "@teambot/store";

const PRUNE_EVERY = 500;

/**
 * Sliding-window counter per key, stored in gateway_hits so limits survive a restart (a restart must not hand a
 * code guesser or a chatty agent a fresh budget). `name` separates the limiters sharing the table.
 */
export class Limiter {
  private readonly db: Db;
  private readonly name: string;
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private inserts = 0;

  constructor(db: Db, name: string, max: number, windowMs: number, now: () => number) {
    this.db = db;
    this.name = name;
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }

  private key(key: string): string {
    return `${this.name}:${key.slice(0, 200)}`;
  }

  private count(k: string, at: number): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM gateway_hits WHERE key = ? AND at > ?", [k, at - this.windowMs])?.n ?? 0;
  }

  /** Counts a hit; false when the key is over its limit (the hit is then not counted). */
  hit(key: string): boolean {
    const k = this.key(key);
    const at = this.now();
    return this.db.tx(() => {
      this.db.run("DELETE FROM gateway_hits WHERE key = ? AND at <= ?", [k, at - this.windowMs]);
      if (this.count(k, at) >= this.max) return false;
      this.db.run("INSERT INTO gateway_hits (key, at, until) VALUES (?, ?, ?)", [k, at, at + this.windowMs]);
      if (++this.inserts % PRUNE_EVERY === 0) this.db.run("DELETE FROM gateway_hits WHERE until < ?", [at]);
      return true;
    });
  }

  blocked(key: string): boolean {
    return this.count(this.key(key), this.now()) >= this.max;
  }
}
