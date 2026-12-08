/** Sliding-window counter per key (in memory: limits reset on restart, which is acceptable for abuse brakes). */
export class Limiter {
  private hits = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;

  constructor(max: number, windowMs: number, now: () => number = Date.now) {
    this.max = max;
    this.windowMs = windowMs;
    this.now = now;
  }

  private recent(key: string): number[] {
    const cut = this.now() - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((t) => t > cut);
    if (list.length) this.hits.set(key, list);
    else this.hits.delete(key);
    return list;
  }

  /** Counts a hit; false when the key is over its limit (the hit is then not counted). */
  hit(key: string): boolean {
    const list = this.recent(key);
    if (list.length >= this.max) return false;
    list.push(this.now());
    this.hits.set(key, list);
    if (this.hits.size > 10_000) this.hits.clear();
    return true;
  }

  blocked(key: string): boolean {
    return this.recent(key).length >= this.max;
  }
}
