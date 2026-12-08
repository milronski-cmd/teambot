import { readFileSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

export interface LockInfo {
  pid: number;
  port?: number;
  startedAt: string;
}

export interface InstanceLock {
  readonly path: string;
  update(patch: Partial<LockInfo>): void;
  release(): void;
}

export interface LockDeps {
  path: string;
  pid?: number;
  now?: () => number;
  isAlive?: (pid: number) => boolean;
  /** True when the holder answers its health endpoint. */
  probe?: (info: LockInfo) => Promise<boolean>;
  /** A live holder that does not answer yet is still trusted for this long (it may be starting). */
  startupGraceMs?: number;
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export async function probeHealth(info: LockInfo, fetchFn: typeof fetch = fetch): Promise<boolean> {
  if (!info.port) return false;
  try {
    const res = await fetchFn(`http://127.0.0.1:${info.port}/api/v1/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

export function readLock(path: string): LockInfo | undefined {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as LockInfo;
    return typeof v.pid === "number" ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Single-instance lock: an exclusively created file with pid and port. A leftover file from a crash is
 * taken over when its pid is gone, or when the pid was reused by another program (no health answer
 * after the startup grace period). Windows recycles pids, so the pid alone is not proof.
 */
export async function acquireLock(deps: LockDeps): Promise<{ ok: true; lock: InstanceLock } | { ok: false; holder: LockInfo }> {
  const pid = deps.pid ?? process.pid;
  const now = deps.now ?? Date.now;
  const isAlive = deps.isAlive ?? pidAlive;
  const probe = deps.probe ?? ((i: LockInfo) => probeHealth(i));
  const grace = deps.startupGraceMs ?? 60_000;
  mkdirSync(dirname(deps.path), { recursive: true });
  let info: LockInfo = { pid, startedAt: new Date(now()).toISOString() };

  const tryCreate = () => {
    try {
      writeFileSync(deps.path, JSON.stringify(info), { flag: "wx" });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    if (tryCreate()) {
      const lock: InstanceLock = {
        path: deps.path,
        update(patch) {
          info = { ...info, ...patch };
          writeFileSync(deps.path, JSON.stringify(info));
        },
        release() {
          if (readLock(deps.path)?.pid === pid) {
            try {
              unlinkSync(deps.path);
            } catch {
              // Already gone.
            }
          }
        },
      };
      return { ok: true, lock };
    }
    const holder = readLock(deps.path);
    if (holder && isAlive(holder.pid)) {
      const young = now() - Date.parse(holder.startedAt) < grace;
      if (young || (await probe(holder))) return { ok: false, holder };
    }
    // Another starter may have taken over the stale lock meanwhile (the probe awaits); never delete its fresh lock.
    const current = readLock(deps.path);
    if (holder && current && (current.pid !== holder.pid || current.startedAt !== holder.startedAt)) continue;
    try {
      unlinkSync(deps.path);
    } catch {
      // Another starter removed it first; the next create decides.
    }
  }
  const holder = readLock(deps.path);
  return { ok: false, holder: holder ?? { pid: -1, startedAt: new Date(now()).toISOString() } };
}
