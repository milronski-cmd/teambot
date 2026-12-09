// Adapted from OpenMausBot server/env-path.ts (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors): cmd-shim
// parsing and the install folders a background service's PATH lacks.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";

export type Env = Record<string, string | undefined>;

/** How to start a CLI without a shell: the executable plus the arguments that come before the CLI's own. */
export interface Launch {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** Folders CLIs are installed to that a background service's PATH often lacks. */
function fallbackDirs(env: Env, platform: NodeJS.Platform): string[] {
  const home = env.USERPROFILE ?? env.HOME;
  if (platform === "win32") {
    return [
      ...(home ? [join(home, ".local", "bin")] : []),
      ...(env.APPDATA ? [join(env.APPDATA, "npm")] : []),
      ...(env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, "pnpm")] : []),
    ];
  }
  return [...(home ? [join(home, ".local", "bin")] : []), "/usr/local/bin", "/opt/homebrew/bin"];
}

const pathOf = (env: Env): string => env.PATH ?? env.Path ?? env.path ?? "";

function candidates(name: string, env: Env, platform: NodeJS.Platform): string[] {
  const exts = platform === "win32"
    ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase())
    : [];
  const hasExt = /\.[a-z0-9]+$/i.test(name);
  const names = platform === "win32" ? [...(hasExt ? [name] : []), ...exts.map((e) => name + e)] : [name];
  if (isAbsolute(name) || name.includes("/") || name.includes("\\")) return names.map((n) => resolve(n));
  const dirs = [...pathOf(env).split(platform === "win32" ? ";" : delimiter), ...fallbackDirs(env, platform)].filter(Boolean);
  return dirs.flatMap((dir) => names.map((n) => join(dir.replace(/^"|"$/g, ""), n)));
}

/**
 * Finds a CLI on PATH (and the usual install folders) and returns a shell-free way to start it.
 * Windows `.cmd`/`.bat` shims cannot be spawned with `shell: false`; npm and pnpm shims are read and
 * their target script is started with Node directly. Other batch files are refused, because routing
 * arguments (system prompts) through cmd.exe would allow command injection.
 */
export function locateCli(name: string, env: Env = process.env, platform: NodeJS.Platform = process.platform): Launch | undefined {
  for (const file of candidates(name, env, platform)) {
    if (!isFile(file)) continue;
    const lower = file.toLowerCase();
    if (platform === "win32" && (lower.endsWith(".cmd") || lower.endsWith(".bat"))) {
      const launch = launchFromShim(file, env, platform);
      if (launch) return launch;
      continue;
    }
    return { command: file, args: [] };
  }
  return undefined;
}

/** Reads an npm/pnpm cmd-shim and returns its target (a script run by Node, or an executable). */
export function launchFromShim(shimPath: string, env: Env = process.env, platform: NodeJS.Platform = process.platform): Launch | undefined {
  let text: string;
  try {
    text = readFileSync(shimPath, "utf8");
  } catch {
    return undefined;
  }
  const dir = dirname(shimPath);
  const targets = [...text.matchAll(/"%~?dp0%?\\?([^"%]+)"\s+%\*/gi)]
    .map((m) => resolve(dir, (m[1] ?? "").replaceAll("\\", "/")))
    .filter((t) => !/[\\/]node(\.exe)?$/i.test(t));
  const target = targets.find((t) => isFile(t));
  if (!target) return undefined;
  if (/\.(exe|com)$/i.test(target)) return { command: target, args: [] };
  if (!/\.(c|m)?js$/i.test(target)) return undefined;
  const node = nodeFor(dir, env, platform);
  return { ...node, args: [...node.args, target] };
}

function nodeFor(shimDir: string, env: Env, platform: NodeJS.Platform): Launch {
  const local = join(shimDir, platform === "win32" ? "node.exe" : "node");
  if (isFile(local)) return { command: local, args: [] };
  const onPath = locateCli("node", env, platform);
  if (onPath && onPath.args.length === 0) return onPath;
  // Inside Electron, process.execPath is the app; it behaves as Node only with this flag.
  return process.versions.electron
    ? { command: process.execPath, args: [], env: { ELECTRON_RUN_AS_NODE: "1" } }
    : { command: process.execPath, args: [] };
}

/** Provider credentials a subscription CLI must not inherit: with an API key in its env a CLI bills the key, not the plan. */
export const PROVIDER_CREDENTIAL_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "XAI_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
  "MISTRAL_API_KEY",
  "DEEPSEEK_API_KEY",
] as const;

/**
 * The child env: base env minus provider credentials (except those kept on purpose) and minus TeamBot's own secrets.
 * With a proxy configured, loopback is added to NO_PROXY: TeamBot's MCP server listens on 127.0.0.1.
 */
export function childEnv(
  base: Env,
  opts: { keep?: readonly string[]; set?: Record<string, string> } = {},
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const keep = new Set((opts.keep ?? []).map((k) => k.toUpperCase()));
  const drop = new Set<string>(PROVIDER_CREDENTIAL_ENV.filter((k) => !keep.has(k)));
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (drop.has(upper)) continue;
    if (/^TEAMBOT_.*(SECRET|TOKEN|KEY|PASSWORD)/.test(upper) && !keep.has(upper)) continue;
    out[k] = v;
  }
  const env = { ...out, ...(opts.set ?? {}) };
  withLoopbackNoProxy(env, platform);
  return env;
}

const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "::1"];

function withLoopbackNoProxy(env: Record<string, string>, platform: NodeJS.Platform): void {
  if (!Object.entries(env).some(([k, v]) => /^(https?|all)_proxy$/i.test(k) && v.trim())) return;
  const names = Object.keys(env).filter((k) => k.toUpperCase() === "NO_PROXY");
  const hosts = new Set(names.flatMap((k) => (env[k] ?? "").split(",")).map((h) => h.trim()).filter(Boolean));
  for (const h of LOOPBACK_HOSTS) hosts.add(h);
  const value = [...hosts].join(",");
  for (const k of names) delete env[k];
  env.NO_PROXY = value;
  if (platform !== "win32") env.no_proxy = value;
}

/** Throws when the working folder is missing: running the agent somewhere else instead (its home folder) is never safe. */
export function spawnCli(launch: Launch, extraArgs: string[], opts: { cwd: string; env: Record<string, string> }): ChildProcessWithoutNullStreams {
  if (!isDir(opts.cwd)) throw new Error(`working folder not found: ${opts.cwd}`);
  return spawn(launch.command, [...launch.args, ...extraArgs], {
    cwd: opts.cwd,
    env: { ...opts.env, ...(launch.env ?? {}) },
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    windowsHide: true,
  });
}

/** Stops the process and its children (a CLI runs shells and MCP servers of its own). */
export function killTree(child: { pid?: number | undefined; exitCode: number | null; signalCode: NodeJS.Signals | null; kill(signal?: NodeJS.Signals): boolean }): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32" && child.pid) {
    try {
      const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", shell: false, windowsHide: true });
      killer.on("error", () => child.kill());
      return;
    } catch {
      child.kill();
      return;
    }
  }
  child.kill("SIGTERM");
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 2_000).unref();
}

/** Runs a short command (version, login status) and captures its output. Never throws. */
export function runCapture(launch: Launch, args: string[], opts: { env: Record<string, string>; timeoutMs?: number; cwd?: string }): Promise<{ code: number | null; stdout: string; stderr: string; error?: string }> {
  return new Promise((done) => {
    let stdout = "";
    let stderr = "";
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawnCli(launch, args, { cwd: opts.cwd ?? homedir(), env: opts.env });
    } catch (err) {
      done({ code: null, stdout, stderr, error: (err as Error).message });
      return;
    }
    const timer = setTimeout(() => {
      killTree(child);
      done({ code: null, stdout, stderr, error: "timed out" });
    }, opts.timeoutMs ?? 10_000);
    child.stdin.end();
    child.stdout.on("data", (d: Buffer) => { if (stdout.length < 65_536) stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { if (stderr.length < 65_536) stderr += d.toString("utf8"); });
    child.on("error", (err) => {
      clearTimeout(timer);
      done({ code: null, stdout, stderr, error: err.message });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr });
    });
  });
}

/** Last part of a stream, for error messages. */
export class Tail {
  private text = "";
  private max: number;
  constructor(max = 4_000) {
    this.max = max;
  }
  push(chunk: string): void {
    this.text = (this.text + chunk).slice(-this.max);
  }
  toString(): string {
    return this.text.trim();
  }
}
