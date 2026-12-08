import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Directory name for an id: readable ids stay readable, anything else becomes a digest (no path tricks). */
export function safeName(id: string): string {
  if (/^[A-Za-z0-9_-]{1,64}$/.test(id)) return id;
  return `h_${createHash("sha256").update(id).digest("hex").slice(0, 24)}`;
}

export interface AgentDirs {
  root: string;
  /** Persistent browser profile. Stable for the agent's lifetime, never swapped for a fresh one. */
  profile: string;
  /** The agent's working folder for files, screenshots and host shell commands. */
  workspace: string;
}

export function agentDirs(home: string, agentId: string): AgentDirs {
  const root = join(home, safeName(agentId));
  return { root, profile: join(root, "profile"), workspace: join(root, "workspace") };
}

export function stationDir(home: string, loginId: string): string {
  return join(home, "_stations", safeName(loginId));
}

function realOrSelf(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

/** Real path of `p`, or of its nearest existing ancestor joined with the rest (for files not written yet). */
function realPathLenient(p: string): string {
  let current = p;
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(current), ...rest.reverse());
    } catch {
      const parent = dirname(current);
      if (parent === current) return p;
      rest.push(current.slice(parent.length).replace(/^[\\/]+/, ""));
      current = parent;
    }
  }
}

/**
 * Resolves a user/model-supplied path inside `root`. Security invariant: the result (after
 * following symlinks and junctions) never leaves `root`.
 */
export function resolveInside(root: string, userPath: string): string {
  if (typeof userPath !== "string" || userPath.length === 0) throw new Error("path is required");
  if (userPath.includes("\0")) throw new Error("invalid path");
  const base = realOrSelf(resolve(root));
  const target = isAbsolute(userPath) ? resolve(userPath) : resolve(base, userPath);
  const real = realPathLenient(target);
  for (const candidate of [target, real]) {
    const rel = relative(base, candidate);
    if (rel === "" ) continue;
    if (rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).includes("..")) {
      throw new Error(`path is outside the agent's workspace: ${userPath}`);
    }
  }
  return target;
}
