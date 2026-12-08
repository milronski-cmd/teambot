// Adapted from OpenMausBot server/container-computer.ts (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)
// Runtime preference on Windows, podman keep-id, loopback-only viewer port, private IPC/cgroup namespaces, labels.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandRunner, RunResult } from "../util/process.ts";

export type ContainerRuntime = "podman" | "docker";

export interface ContainerConfig {
  /** Off by default: containers are used only when enabled and a healthy runtime is found. */
  enabled: boolean;
  image: string;
  memory: string;
  cpus: number;
  shmSize: string;
  pidsLimit: number;
  /** Port the image serves noVNC on inside the container. */
  viewerPort: number;
  /** Home folder inside the container; the agent's workspace is mounted below it. */
  guestWorkspace: string;
  guestUser: string;
}

export const DEFAULT_CONTAINER: ContainerConfig = {
  enabled: false,
  image: "trycua/cua-xfce:latest",
  memory: "4g",
  cpus: 2,
  shmSize: "1g",
  pidsLimit: 1024,
  viewerPort: 6901,
  guestWorkspace: "/home/cua/workspace",
  guestUser: "cua",
};

export const MANAGED_LABEL = "com.teambot.computer";

/** Container names come from a digest of the agent id, never from names a model controls. */
export function containerName(agentId: string): string {
  return `teambot-computer-${createHash("sha256").update(agentId).digest("hex").slice(0, 16)}`;
}

/** Podman on Windows runs in a WSL2 machine that sees Windows drives under /mnt/<drive>. */
export function engineHostPath(runtime: ContainerRuntime, path: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32" || runtime !== "podman") return path;
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(path);
  return m ? `/mnt/${m[1]!.toLowerCase()}/${m[2]!.replace(/\\/g, "/")}` : path;
}

export interface RunArgsInput {
  platform?: NodeJS.Platform;
  runtime: ContainerRuntime;
  agentId: string;
  workspaceDir: string;
  vncPassword: string;
  timezone: string;
  locale: string;
  config: ContainerConfig;
}

export function containerRunArgs(i: RunArgsInput): string[] {
  const c = i.config;
  const args = ["run", "-d", "--name", containerName(i.agentId), "--hostname", "teambot-computer"];
  if (i.runtime === "podman") args.push("--userns", "keep-id:uid=1000,gid=1000");
  args.push(
    "--label", `${MANAGED_LABEL}=1`,
    "--label", `${MANAGED_LABEL}.agent=${createHash("sha256").update(i.agentId).digest("hex").slice(0, 16)}`,
    "--memory", c.memory,
    "--cpus", String(c.cpus),
    "--pids-limit", String(c.pidsLimit),
    "--shm-size", c.shmSize,
    "--ipc", "private",
    "--cgroupns", "private",
    "--security-opt", "no-new-privileges",
    "--mount", i.runtime === "podman"
      ? `type=bind,source=${engineHostPath(i.runtime, i.workspaceDir, i.platform)},target=${c.guestWorkspace},relabel=private`
      : `type=bind,source=${i.workspaceDir},target=${c.guestWorkspace}`,
    "-e", `VNC_PW=${i.vncPassword}`,
    "-e", `TZ=${i.timezone}`,
    "-e", `LANG=${i.locale.replace("-", "_")}.UTF-8`,
    "-p", `127.0.0.1::${c.viewerPort}`,
    c.image,
  );
  return args;
}

export function containerExecArgs(agentId: string, command: string, opts: { user: string; cwd: string }): string[] {
  return ["exec", "--user", opts.user, "--workdir", opts.cwd, containerName(agentId), "bash", "-lc", command];
}

export const containerStartArgs = (agentId: string): string[] => ["start", containerName(agentId)];
export const containerStopArgs = (agentId: string): string[] => ["stop", "-t", "10", containerName(agentId)];
export const containerStateArgs = (agentId: string): string[] => ["inspect", "--format", "{{.State.Status}}", containerName(agentId)];
export const containerPortArgs = (agentId: string, port: number): string[] => ["port", containerName(agentId), `${port}/tcp`];

/** "127.0.0.1:49153" (or several lines, IPv6 too) -> 49153 on loopback. */
export function parsePortOutput(out: string): number | undefined {
  for (const line of out.split(/\r?\n/)) {
    const m = /^(?:127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\]):(\d+)\s*$/.exec(line.trim());
    if (m) return Number(m[1]);
  }
  return undefined;
}

/** Podman first on Windows (the installer's own WSL2 runtime), then Docker. Only a runtime whose daemon answers counts. */
export async function detectContainerRuntime(run: CommandRunner, platform: NodeJS.Platform = process.platform): Promise<ContainerRuntime | undefined> {
  const order: ContainerRuntime[] = platform === "win32" ? ["podman", "docker"] : ["docker", "podman"];
  for (const rt of order) {
    const r = await run(rt, ["info"], { timeoutMs: 15_000 }).catch(() => undefined);
    if (r && r.code === 0) return rt;
  }
  return undefined;
}

function ok(r: RunResult, what: string): RunResult {
  if (r.code !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
  return r;
}

/** One Linux desktop container per agent (noVNC view, shell). Created on first use, stopped when idle. */
export class ContainerBackend {
  private run: CommandRunner;
  private config: ContainerConfig;
  private runtime: ContainerRuntime | undefined;
  private detected = false;
  private home: string;
  private identity: { timezone: string; locale: string };
  private idleMs: number;
  private log: (msg: string) => void;
  private starting = new Map<string, Promise<{ viewUrl?: string }>>();
  private busy = new Map<string, number>();
  private idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(o: {
    run: CommandRunner;
    config: ContainerConfig;
    home: string;
    identity: { timezone: string; locale: string };
    runtime?: ContainerRuntime;
    /** Stop a container after this long without shell commands or starts. 0 = never. */
    idleMs?: number;
    log?: (msg: string) => void;
  }) {
    this.run = o.run;
    this.config = o.config;
    this.home = o.home;
    this.identity = o.identity;
    this.idleMs = o.idleMs ?? 0;
    this.log = o.log ?? (() => {});
    if (o.runtime) {
      this.runtime = o.runtime;
      this.detected = true;
    }
  }

  private clearIdle(agentId: string): void {
    const t = this.idleTimers.get(agentId);
    if (t) clearTimeout(t);
    this.idleTimers.delete(agentId);
  }

  private armIdle(agentId: string): void {
    this.clearIdle(agentId);
    if (this.idleMs <= 0 || (this.busy.get(agentId) ?? 0) > 0) return;
    const t = setTimeout(() => {
      this.idleTimers.delete(agentId);
      if ((this.busy.get(agentId) ?? 0) > 0) return;
      void this.stop(agentId).catch((err: unknown) => this.log(`stopping idle container failed: ${err instanceof Error ? err.message : String(err)}`));
    }, this.idleMs);
    t.unref?.();
    this.idleTimers.set(agentId, t);
  }

  private async track<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    this.busy.set(agentId, (this.busy.get(agentId) ?? 0) + 1);
    this.clearIdle(agentId);
    try {
      return await fn();
    } finally {
      const n = (this.busy.get(agentId) ?? 1) - 1;
      if (n > 0) this.busy.set(agentId, n);
      else this.busy.delete(agentId);
      this.armIdle(agentId);
    }
  }

  async available(): Promise<ContainerRuntime | undefined> {
    if (!this.config.enabled) return undefined;
    if (!this.detected) {
      this.runtime = await detectContainerRuntime(this.run);
      this.detected = true;
    }
    return this.runtime;
  }

  private password(agentRoot: string): string {
    const file = join(agentRoot, "container.json");
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { vncPassword?: string };
      if (saved.vncPassword) return saved.vncPassword;
    } catch {}
    const vncPassword = randomBytes(12).toString("base64url");
    mkdirSync(agentRoot, { recursive: true });
    writeFileSync(file, JSON.stringify({ vncPassword }), { mode: 0o600 });
    return vncPassword;
  }

  /** Starts (or creates) the agent's container; returns the loopback noVNC URL. Concurrent callers share one start. */
  ensure(agentId: string, dirs: { root: string; workspace: string }): Promise<{ viewUrl?: string }> {
    let p = this.starting.get(agentId);
    if (!p) {
      p = this.track(agentId, () => this.start(agentId, dirs)).finally(() => this.starting.delete(agentId));
      this.starting.set(agentId, p);
    }
    return p;
  }

  private async start(agentId: string, dirs: { root: string; workspace: string }): Promise<{ viewUrl?: string }> {
    const rt = await this.available();
    if (!rt) throw new Error("no container runtime available");
    mkdirSync(dirs.workspace, { recursive: true });
    const state = await this.run(rt, containerStateArgs(agentId), { timeoutMs: 15_000 });
    const pw = this.password(dirs.root);
    if (state.code !== 0) {
      ok(await this.run(rt, containerRunArgs({ runtime: rt, agentId, workspaceDir: dirs.workspace, vncPassword: pw, timezone: this.identity.timezone, locale: this.identity.locale, config: this.config }), { timeoutMs: 10 * 60_000 }), "container create");
    } else if (state.stdout.trim() !== "running") {
      ok(await this.run(rt, containerStartArgs(agentId), { timeoutMs: 2 * 60_000 }), "container start");
    }
    const port = parsePortOutput((await this.run(rt, containerPortArgs(agentId, this.config.viewerPort), { timeoutMs: 15_000 })).stdout);
    return port ? { viewUrl: `http://127.0.0.1:${port}/vnc.html?autoconnect=1&resize=scale&password=${encodeURIComponent(pw)}` } : {};
  }

  async exec(agentId: string, command: string, opts: { timeoutMs: number; maxOutputBytes?: number; signal?: AbortSignal }): Promise<RunResult> {
    const rt = await this.available();
    if (!rt) throw new Error("no container runtime available");
    return this.track(agentId, () => this.run(rt, containerExecArgs(agentId, command, { user: this.config.guestUser, cwd: this.config.guestWorkspace }), {
      timeoutMs: opts.timeoutMs,
      ...(opts.maxOutputBytes !== undefined ? { maxOutputBytes: opts.maxOutputBytes } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    }));
  }

  async stop(agentId: string): Promise<void> {
    this.clearIdle(agentId);
    const rt = await this.available();
    if (!rt) return;
    await this.run(rt, containerStopArgs(agentId), { timeoutMs: 60_000 });
  }

  /** Drops pending idle timers (service shutdown). */
  dispose(): void {
    for (const id of [...this.idleTimers.keys()]) this.clearIdle(id);
  }
}
