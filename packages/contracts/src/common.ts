import { z } from "zod";

/** ISO-8601 timestamp with offset, e.g. 2026-12-08T21:00:00.000Z */
export const Timestamp = z.string();
export type Timestamp = z.infer<typeof Timestamp>;

/** Ids are opaque strings with a readable prefix: agt_, tem_, tsk_, gol_, run_, ... */
export const Id = z.string().min(3);
export type Id = z.infer<typeof Id>;

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

/**
 * Injectable clock. Every service factory takes `now?: Clock` in its deps (default systemClock) and uses it for
 * every time it stores or compares (createdAt, cooldowns, TTLs, measurement dates, "today"). Evals pass their own
 * clock to backdate history; production passes nothing. Timers (setTimeout) stay real time.
 */
export type Clock = () => Date;
export const systemClock: Clock = () => new Date();

export const nowIso = (clock: Clock = systemClock): string => clock().toISOString();

/**
 * Where a piece of information came from. Every fact, evidence item and memory carries one.
 * Evidence from a tool call has kind "tool" and ref = the ToolCall id; the tool handler that receives the
 * evidence checks the ref with ToolContext.lookupCall, takes `at` from the recorded call and downgrades
 * evidence whose ref is unknown to kind "agent". Agents never set the time of tool evidence themselves.
 */
export const Provenance = z.object({
  kind: z.enum(["user", "agent", "tool", "web", "api", "document", "import", "system"]),
  ref: z.string().optional(),
  title: z.string().optional(),
  url: z.string().optional(),
  at: Timestamp,
});
export type Provenance = z.infer<typeof Provenance>;

/** official = vendor docs / first-party data, community = Reddit/forums/GitHub, unverified = single unknown source. */
export const Trust = z.enum(["official", "community", "unverified", "own-result"]);
export type Trust = z.infer<typeof Trust>;

export const Confidence = z.number().min(0).max(1);

export const Budget = z.object({
  usdPerDay: z.number().nonnegative().optional(),
  usdPerMonth: z.number().nonnegative().optional(),
  /** Input + output tokens per local day (cache reads not counted); also limits agent CLIs on a subscription. */
  tokensPerDay: z.number().int().nonnegative().optional(),
  /**
   * Agent turns on an agent CLI per local day: the limit for CLI agents on a subscription, where USD stays 0. One-shot side
   * calls through the CLI (classify, verify, memory, critic) are not turns; their tokens count in tokensPerDay.
   */
  turnsPerDay: z.number().int().nonnegative().optional(),
  /** Per task: hard ceiling; the run pauses at the limit instead of silently continuing. */
  usdPerTask: z.number().nonnegative().optional(),
});
export type Budget = z.infer<typeof Budget>;

export const Usage = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  cachedInputTokens: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().default(0),
});
export type Usage = z.infer<typeof Usage>;

export const Locale = z.enum(["nl", "en"]);
export type Locale = z.infer<typeof Locale>;

/** A claim backed by data. Used by tasks (done-when evidence), decisions and change records. */
export const Evidence = z.object({
  claim: z.string(),
  value: z.string().optional(),
  source: Provenance,
  trust: Trust.default("unverified"),
});
export type Evidence = z.infer<typeof Evidence>;

/**
 * Who did something (audit log, memory journal, approvals, change records). One naming rule for every package:
 * "user" (dashboard or desktop session) · "user:<deviceId>" (paired phone) · "channel:<kind>:<senderId>" (paired
 * chat sender) · "agent:<agentId>" · "system:<package>" (background work, e.g. "system:memory").
 */
export const actor = {
  user: "user",
  device: (deviceId: string): string => `user:${deviceId}`,
  channel: (kind: string, senderId: string): string => `channel:${kind}:${senderId}`,
  agent: (agentId: string): string => `agent:${agentId}`,
  system: (pkg: string): string => `system:${pkg}`,
} as const;

/** True for actors that are the person (any session, phone or paired chat sender), false for agents and the system. */
export const isPersonActor = (a: string): boolean => a === "user" || a.startsWith("user:") || a.startsWith("channel:");

/**
 * Expected failure of a service call (unknown id, wrong state, invalid input). apps/server maps `status` to the
 * HTTP status and `code` to the error body; any other thrown error becomes a 500. Packages may keep their own
 * error classes as long as they carry a numeric 4xx `status` and a string `code`.
 */
export class ServiceError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status: number, message?: string, options?: { cause?: unknown }) {
    super(message ?? code, options);
    this.name = "ServiceError";
    this.code = code;
    this.status = status;
  }
}

/** HTTP status for an error thrown by a service: a 4xx `status` with a string `code`, otherwise 500. */
export function errorStatus(err: unknown): number {
  if (typeof err !== "object" || err === null) return 500;
  const { status, code } = err as { status?: unknown; code?: unknown };
  return typeof status === "number" && status >= 400 && status < 500 && typeof code === "string" ? status : 500;
}
