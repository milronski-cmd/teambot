import { spawn } from "node:child_process";
import { existsSync, readlinkSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { runCommand, type CommandRunner } from "../util/process.ts";
import { sleep } from "../util/sync.ts";

export interface ProcessInfo {
  pid: number;
  commandLine: string;
}

/** Seam over the OS process table, so tests can fake it. */
export interface ProcessControl {
  /** Running processes whose command line names a --user-data-dir. */
  list(): Promise<ProcessInfo[]>;
  /** Ends the process and everything it started. */
  killTree(pid: number): Promise<void>;
}

const LIST_WINDOWS = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "Get-CimInstance Win32_Process -Filter \"CommandLine LIKE '%--user-data-dir=%'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
].join("; ");

export function parseWindowsProcessList(json: string): ProcessInfo[] {
  const text = json.trim();
  if (!text) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = Array.isArray(raw) ? raw : [raw];
  return rows.flatMap((r) => {
    const row = r as { ProcessId?: unknown; CommandLine?: unknown };
    return typeof row.ProcessId === "number" && typeof row.CommandLine === "string" ? [{ pid: row.ProcessId, commandLine: row.CommandLine }] : [];
  });
}

export function parsePsList(out: string): ProcessInfo[] {
  return out.split(/\r?\n/).flatMap((line) => {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    return m && m[2]!.includes("--user-data-dir=") ? [{ pid: Number(m[1]), commandLine: m[2]! }] : [];
  });
}

export function systemProcessControl(run: CommandRunner = runCommand, platform: NodeJS.Platform = process.platform): ProcessControl {
  return {
    async list() {
      if (platform === "win32") {
        const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", LIST_WINDOWS], { timeoutMs: 30_000, maxOutputBytes: 4 * 1024 * 1024 });
        return r.code === 0 ? parseWindowsProcessList(r.stdout) : [];
      }
      const r = await run("ps", ["-eo", "pid=,args="], { timeoutMs: 15_000, maxOutputBytes: 4 * 1024 * 1024 });
      return r.code === 0 ? parsePsList(r.stdout) : [];
    },
    killTree: (pid) =>
      new Promise<void>((done) => {
        if (platform !== "win32") {
          try {
            process.kill(pid, "SIGKILL");
          } catch {}
          return done();
        }
        const tk = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
        tk.on("error", () => done());
        tk.on("exit", () => done());
      }),
  };
}

const normalize = (p: string, platform: NodeJS.Platform): string => {
  const r = resolve(p).replace(/[\\/]+$/, "");
  return platform === "win32" ? r.replace(/\//g, "\\").toLowerCase() : r;
};

/** The --user-data-dir of a Chrome command line (quoted or not). */
export function userDataDirOf(commandLine: string): string | undefined {
  const m = /--user-data-dir=(?:"([^"]+)"|'([^']+)'|([^\s"']+))/.exec(commandLine);
  return m?.[1] ?? m?.[2] ?? m?.[3];
}

/**
 * Is a browser still running on this profile? Windows: Chrome holds `lockfile` open without sharing (a stale
 * one is removed). Elsewhere: `SingletonLock` points at "<host>-<pid>" of a live process.
 */
export function profileInUse(profileDir: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform === "win32") {
    const lock = join(profileDir, "lockfile");
    if (!existsSync(lock)) return false;
    try {
      rmSync(lock);
      return false;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return code === "EBUSY" || code === "EPERM" || code === "EACCES";
    }
  }
  let target: string;
  try {
    target = readlinkSync(join(profileDir, "SingletonLock"));
  } catch {
    return false;
  }
  const m = /^(.*)-(\d+)$/.exec(target);
  if (!m || m[1] !== hostname()) return false;
  try {
    process.kill(Number(m[2]), 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ends browsers left on an agent profile by an engine that crashed: only when the profile is locked, and only
 * processes whose --user-data-dir is exactly this profile (never the user's own browser). Returns the ended pids.
 */
export async function freeProfile(
  profileDir: string,
  pc: ProcessControl,
  opts: { platform?: NodeJS.Platform; waitMs?: number; log?: (msg: string) => void; inUse?: (dir: string) => boolean } = {},
): Promise<number[]> {
  const platform = opts.platform ?? process.platform;
  const inUse = opts.inUse ?? ((dir: string) => profileInUse(dir, platform));
  if (!inUse(profileDir)) return [];
  const want = normalize(profileDir, platform);
  const orphans = (await pc.list().catch(() => [] as ProcessInfo[])).filter((p) => {
    const dir = userDataDirOf(p.commandLine);
    return dir !== undefined && normalize(dir, platform) === want && p.pid !== process.pid;
  });
  for (const p of orphans) await pc.killTree(p.pid);
  if (orphans.length > 0) {
    opts.log?.(`ended ${orphans.length} leftover browser process(es) on ${profileDir}`);
    const until = Date.now() + (opts.waitMs ?? 5000);
    while (inUse(profileDir) && Date.now() < until) await sleep(100);
  }
  return orphans.map((p) => p.pid);
}
