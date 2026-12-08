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

export const nowIso = (): string => new Date().toISOString();

/** Where a piece of information came from. Every fact, evidence item and memory carries one. */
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
  tokensPerDay: z.number().int().nonnegative().optional(),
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
