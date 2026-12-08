import type { DriverEvent, EventBus, McpServerConfig, Usage } from "@teambot/contracts";
import { Prompts } from "./prompts.ts";
import { DriverState, sha256 } from "./state.ts";
import type { CommonDeps, DriverRunRequestWithContext, DriverRunResult } from "./types.ts";
import type { Env } from "./proc.ts";

/** What every driver of one createDrivers call shares. */
export interface Shared {
  state: DriverState;
  prompts: Prompts;
  env: Env;
  bus: EventBus | undefined;
}

export function makeShared(deps: CommonDeps): Shared {
  return {
    state: new DriverState(deps.db),
    prompts: new Prompts(deps.promptsDir),
    env: deps.env ?? process.env,
    bus: deps.bus,
  };
}

export function warn(shared: Shared, message: string): void {
  shared.bus?.publish({ type: "system", data: { level: "warn", message } });
}

// ── Stable prefix ─────────────────────────────────────────────────────────────────────────
export interface ComposedTurn {
  /** System prompt for the CLI's own system channel (the session's prefix). */
  system: string;
  /** The user message: optional instructions (ACP), an update note, per-turn context, then the input. */
  text: string;
  /** Call once the CLI reported its session id and accepted the prompt. */
  commit(sessionId: string | undefined): void;
}

/**
 * Keeps a stable prefix (system + tools) in front of anything volatile, to avoid two OpenMausBot bugs: the prompt cache
 * broken at the start of many turns (#5295) and setup blocks rewritten per session because they followed the volatile
 * first message (#7540). A resumed session keeps the system prompt it started with; changed instructions are delivered
 * once as a note in the user message, and per-turn context always rides in the user message.
 */
export function composeTurn(shared: Shared, driver: string, req: DriverRunRequestWithContext, opts: { systemChannel: boolean }): ComposedTurn {
  const known = req.resumeSessionId ? shared.state.session(driver, req.resumeSessionId) : undefined;
  const wantHash = sha256(req.system);
  const parts: string[] = [];
  let prefix = req.system;
  let deliveredHash = wantHash;
  if (known) {
    prefix = known.prefix;
    if (known.currentHash !== wantHash && req.system.trim()) parts.push(shared.prompts.render("system-update", { system: req.system }));
  } else if (!opts.systemChannel && req.system.trim()) {
    parts.push(shared.prompts.render("acp-instructions", { system: req.system }));
  }
  const context = (req.context ?? []).map((c) => c.trim()).filter(Boolean);
  if (context.length) parts.push(shared.prompts.render("turn-context", { context: context.join("\n\n") }));
  parts.push(req.input);
  return {
    system: opts.systemChannel ? prefix : "",
    text: parts.join("\n\n"),
    commit(sessionId) {
      if (!sessionId) return;
      shared.state.saveSession(driver, sessionId, { prefix: known ? known.prefix : prefix, currentHash: deliveredHash });
    },
  };
}

// ── Usage ─────────────────────────────────────────────────────────────────────────────────
export const zeroUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 });

/**
 * Usage events are increments; their sum always equals the usage run() returns. A CLI's per-call figures are a
 * running lower bound, and its final figure (when it gives one) tops the total up with one last increment.
 */
export class UsageMeter {
  private total = zeroUsage();
  private emit: (e: DriverEvent) => void;

  constructor(emit: (e: DriverEvent) => void) {
    this.emit = emit;
  }

  add(inc: Partial<Usage>): void {
    const u: Usage = {
      inputTokens: Math.max(0, Math.round(inc.inputTokens ?? 0)),
      outputTokens: Math.max(0, Math.round(inc.outputTokens ?? 0)),
      cachedInputTokens: Math.max(0, Math.round(inc.cachedInputTokens ?? 0)),
      costUsd: Math.max(0, inc.costUsd ?? 0),
    };
    if (!u.inputTokens && !u.outputTokens && !u.cachedInputTokens && !u.costUsd) return;
    this.total = {
      inputTokens: this.total.inputTokens + u.inputTokens,
      outputTokens: this.total.outputTokens + u.outputTokens,
      cachedInputTokens: this.total.cachedInputTokens + u.cachedInputTokens,
      costUsd: this.total.costUsd + u.costUsd,
    };
    this.emit({ type: "usage", usage: u });
  }

  /** Tops the total up to the CLI's final figure and returns the run's usage. */
  settle(final?: Partial<Usage>): Usage {
    if (final) {
      this.add({
        inputTokens: (final.inputTokens ?? 0) - this.total.inputTokens,
        outputTokens: (final.outputTokens ?? 0) - this.total.outputTokens,
        cachedInputTokens: (final.cachedInputTokens ?? 0) - this.total.cachedInputTokens,
        costUsd: (final.costUsd ?? 0) - this.total.costUsd,
      });
    }
    return { ...this.total };
  }
}

// ── Tools ─────────────────────────────────────────────────────────────────────────────────
/** MCP server names CLIs accept (they become part of tool names such as mcp__<name>__<tool>). */
export function mcpNames(servers: McpServerConfig[]): { name: string; server: McpServerConfig }[] {
  const used = new Set<string>();
  return servers
    .filter((s) => s.enabled)
    .slice()
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((server) => {
      const base = server.id.replace(/^mcp:/, "").replace(/[^A-Za-z0-9_-]/g, "_").replace(/_{2,}/g, "_") || "server";
      let name = base;
      for (let i = 2; used.has(name); i++) name = `${base}_${i}`;
      used.add(name);
      return { name, server };
    });
}

export const mcpToolId = (serverId: string, tool: string): string => `mcp:${serverId.replace(/^mcp:/, "")}:${tool}`;

/** Text for an approval card: the command, path or the CLI's own title; data, not prose. */
export function describeCall(toolId: string, input: Record<string, unknown>, title?: string): string {
  const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const command = Array.isArray(input.command) ? input.command.map(String).join(" ") : str(input.command);
  const text = command
    ?? str(input.file_path) ?? str(input.path) ?? str(input.notebook_path) ?? str(input.url) ?? str(title)
    ?? (Object.keys(input).length ? JSON.stringify(input) : toolId);
  const reason = str(input.description) ?? str(input.reason) ?? str(input.justification);
  const out = reason && reason !== text ? `${text}\n${reason}` : text;
  return out.length > 600 ? `${out.slice(0, 597)}...` : out;
}

export function notifySession(req: DriverRunRequestWithContext, sessionId: string): void {
  try {
    req.onSession?.(sessionId);
  } catch {
    // a failing listener must not break the CLI protocol
  }
}

/** Asks onPermission; anything but an explicit true (a throw, a stop) is a denial. */
export async function askPermission(
  onPermission: DriverRunRequestWithContext["onPermission"],
  req: { toolId: string; input: Record<string, unknown>; description: string },
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  let onAbort = () => {};
  const aborted = new Promise<false>((resolve) => {
    onAbort = () => resolve(false);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const answer = await Promise.race([Promise.resolve().then(() => onPermission(req)), aborted]);
    return answer === true && !signal?.aborted;
  } catch {
    return false;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

export const planItems = (entries: unknown, title: (e: Record<string, unknown>) => unknown, done: (e: Record<string, unknown>) => boolean): { title: string; done: boolean }[] =>
  (Array.isArray(entries) ? entries : [])
    .filter((e): e is Record<string, unknown> => !!e && typeof e === "object")
    .map((e) => ({ title: String(title(e) ?? ""), done: done(e) }))
    .filter((i) => i.title);

/** Words CLIs use when a subscription window or quota refuses work. */
export const LIMIT_WORDS = /usage limit|limit reached|hit your (?:\w+ )?limit|rate[- ]limit|quota|too many requests|out of (?:credits|usage)|\b429\b/i;

export const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
export const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
export const asNumber = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function errorResult(error: string, usage: Usage = zeroUsage(), sessionId?: string): DriverRunResult {
  return { ...(sessionId ? { sessionId } : {}), usage, finish: "error", error };
}

/** Window name from a duration in minutes: five_hour, seven_day, or "<n>m". */
export function windowName(minutes: number | undefined): string {
  if (minutes === 300) return "five_hour";
  if (minutes === 10_080) return "seven_day";
  if (minutes === 1_440) return "one_day";
  return minutes ? `${minutes}m` : "window";
}

export function epochToIso(v: unknown): string | undefined {
  const n = asNumber(v);
  if (n === undefined || n <= 0) return undefined;
  return new Date(n < 1e12 ? n * 1000 : n).toISOString();
}
