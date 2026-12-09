import { readFileSync, statSync } from "node:fs";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";

export interface Launch {
  command: string;
  args: string[];
  /** Extra environment for the resolved command (Electron as Node). */
  env?: Record<string, string>;
}

/**
 * Windows: start npm/npx/pnpm-installed servers without their cmd.exe shim. Node puts its direct children in a job
 * object that ends them when the engine dies, and a Node launcher does the same for its own children; cmd.exe does
 * not, so a server behind a shim outlives a hard-killed engine. Reading the shim and starting its script with Node
 * keeps the whole chain inside those job objects. Anything that is not a recognised shim starts unchanged.
 */
export function resolveLaunch(
  command: string,
  args: string[],
  env: Record<string, string | undefined>,
  opts: { cwd?: string; platform?: NodeJS.Platform } = {},
): Launch {
  if ((opts.platform ?? process.platform) !== "win32") return { command, args };
  const file = findOnPath(command, env, opts.cwd);
  if (!file || !/\.(cmd|bat)$/i.test(file)) return { command, args };
  const target = shimTarget(file, env);
  if (!target) return { command, args };
  if (/\.(exe|com)$/i.test(target)) return { command: target, args };
  const node = nodeFor(dirname(file), env);
  return { ...node, args: [...node.args, target, ...args] };
}

/** The script or program an npm cmd-shim (also pnpm's) or Node's own npx.cmd/npm.cmd starts. */
export function shimTarget(shimPath: string, env: Record<string, string | undefined>): string | undefined {
  let text: string;
  try {
    text = readFileSync(shimPath, "utf8");
  } catch {
    return undefined;
  }
  const dir = dirname(shimPath);
  const fromDp0 = (rel: string): string => resolve(dir, rel.replace(/^[\\/]+/, "").replaceAll("\\", "/"));

  // npm cmd-shim: "%_prog%"  "%dp0%\node_modules\pkg\bin\cli.js" %*
  for (const m of text.matchAll(/"%~?dp0%?([^"%]+)"\s+%\*/gi)) {
    const target = fromDp0(m[1]!);
    if (!/[\\/]node(\.exe)?$/i.test(target) && isFile(target) && /\.(c|m)?js$|\.(exe|com)$/i.test(target)) return target;
  }

  // Node's npx.cmd / npm.cmd: SET "NPX_CLI_JS=%~dp0\node_modules\npm\bin\npx-cli.js" ... "%NODE_EXE%" "%NPX_CLI_JS%" %*
  const run = /"%NODE_EXE%"\s+"%(\w+)%"\s+%\*/i.exec(text);
  if (run) {
    const set = new RegExp(`SET\\s+"${run[1]}=%~dp0([^"]+)"`, "i").exec(text);
    if (set) {
      const bundled = fromDp0(set[1]!);
      // The shim prefers an npm that was updated globally (npm prefix, %APPDATA%\npm by default).
      const appData = env.APPDATA;
      const updated = appData ? join(appData, "npm", "node_modules", "npm", "bin", bundled.split(/[\\/]/).pop()!) : undefined;
      if (updated && isFile(updated)) return updated;
      if (isFile(bundled)) return bundled;
    }
  }
  return undefined;
}

function nodeFor(shimDir: string, env: Record<string, string | undefined>): Launch {
  const local = join(shimDir, "node.exe");
  if (isFile(local)) return { command: local, args: [] };
  const onPath = findOnPath("node", env);
  if (onPath && /\.exe$/i.test(onPath)) return { command: onPath, args: [] };
  return process.versions.electron ? { command: process.execPath, args: [], env: { ELECTRON_RUN_AS_NODE: "1" } } : { command: process.execPath, args: [] };
}

/** Like cmd.exe: a path is taken as is (PATHEXT added when it has no extension), a bare name is searched on PATH. */
export function findOnPath(command: string, env: Record<string, string | undefined>, cwd?: string): string | undefined {
  const exts = (envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const withExts = (base: string): string[] => (extname(base) ? [base, ...exts.map((e) => base + e)] : exts.map((e) => base + e));
  if (isAbsolute(command) || /[\\/]/.test(command)) return withExts(resolve(cwd ?? process.cwd(), command)).find(isFile);
  const dirs = (envValue(env, "PATH") ?? "").split(";").map((d) => d.trim().replace(/^"|"$/g, "")).filter(Boolean);
  for (const dir of dirs) {
    const hit = withExts(join(dir, command)).find(isFile);
    if (hit) return hit;
  }
  return undefined;
}

/** The child's environment on top of the engine's, with Windows' case-insensitive names (the child's value wins). */
export function mergeEnv(base: Record<string, string | undefined>, over: Record<string, string>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    for (const existing of Object.keys(out)) if (existing.toUpperCase() === k.toUpperCase()) delete out[existing];
    out[k] = v;
  }
  return out;
}

function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const key = Object.keys(env).find((k) => k.toUpperCase() === name);
  return key ? env[key] : undefined;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}
