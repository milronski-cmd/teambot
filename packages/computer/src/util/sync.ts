/** Promise-based mutual exclusion keyed by a string (one writer per login, one agent on the host). */
export class KeyedMutex {
  private holders = new Map<string, string>();
  private queues = new Map<string, { holder: string; resolve: () => void; reject: (e: unknown) => void }[]>();

  holder(key: string): string | undefined {
    return this.holders.get(key);
  }

  tryLock(key: string, holder: string): boolean {
    const current = this.holders.get(key);
    if (current === holder) return true;
    if (current !== undefined) return false;
    this.holders.set(key, holder);
    return true;
  }

  async lock(key: string, holder: string, signal?: AbortSignal): Promise<void> {
    if (this.tryLock(key, holder)) return;
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const q = this.queues.get(key);
        const i = q?.indexOf(entry) ?? -1;
        if (q && i >= 0) q.splice(i, 1);
        reject(signal?.reason);
      };
      const entry = {
        holder,
        resolve: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        },
        reject,
      };
      const queue = this.queues.get(key) ?? [];
      queue.push(entry);
      this.queues.set(key, queue);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** Releases the lock if `holder` holds it and hands it to the next waiter. */
  unlock(key: string, holder: string): boolean {
    if (this.holders.get(key) !== holder) return false;
    const next = this.queues.get(key)?.shift();
    if (next) {
      this.holders.set(key, next.holder);
      next.resolve();
    } else {
      this.holders.delete(key);
      this.queues.delete(key);
    }
    return true;
  }

  waiting(key: string): string[] {
    return (this.queues.get(key) ?? []).map((e) => e.holder);
  }
}

/**
 * Live-view frame queue: keeps only the newest frames (a slow viewer skips frames instead of
 * growing memory) and ends when closed.
 */
export class LatestQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiter: ((r: IteratorResult<T>) => void) | undefined;
  private done = false;
  private max: number;
  private onClose: (() => void) | undefined;

  constructor(max = 2, onClose?: () => void) {
    this.max = max;
    this.onClose = onClose;
  }

  push(item: T): void {
    if (this.done) return;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = undefined;
      w({ value: item, done: false });
      return;
    }
    this.items.push(item);
    if (this.items.length > this.max) this.items.splice(0, this.items.length - this.max);
  }

  close(): void {
    if (this.done) return;
    this.done = true;
    this.items = [];
    const w = this.waiter;
    this.waiter = undefined;
    w?.({ value: undefined, done: true });
    this.onClose?.();
  }

  get closed(): boolean {
    return this.done;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => { this.waiter = resolve; });
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

export const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
