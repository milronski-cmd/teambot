import { createHash } from "node:crypto";
import type { Usage } from "@teambot/contracts";

/** JSON with sorted object keys, so equal inputs give equal strings regardless of key order. */
export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value)) ?? "null";
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys((value as Record<string, unknown>)[key]);
    return out;
  }
  return value;
}

export function shortHash(value: unknown): string {
  return createHash("sha256").update(stableStringify(value)).digest("hex").slice(0, 16);
}

export function emptyUsage(): Usage {
  return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 };
}

const tokens = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.round(n) : 0);
const usd = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

/** Usage as the contract requires it (non-negative integer tokens), whatever a provider reported. */
export function normalizeUsage(u: Partial<Usage> | undefined): Usage {
  return { inputTokens: tokens(u?.inputTokens), outputTokens: tokens(u?.outputTokens), cachedInputTokens: tokens(u?.cachedInputTokens), costUsd: usd(u?.costUsd) };
}

export function addUsage(total: Usage, add: Partial<Usage> | undefined): Usage {
  const a = normalizeUsage(add);
  return {
    inputTokens: total.inputTokens + a.inputTokens,
    outputTokens: total.outputTokens + a.outputTokens,
    cachedInputTokens: total.cachedInputTokens + a.cachedInputTokens,
    costUsd: total.costUsd + a.costUsd,
  };
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : stableStringify(err);
}

/** Caps a tool output for the model; large outputs become a truncated JSON string. */
export function capOutput(output: unknown, maxChars: number): unknown {
  const text = typeof output === "string" ? output : stableStringify(output);
  return text.length <= maxChars ? output : capText(text, maxChars);
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() !== "" ? v : undefined;
}

export function asStringArray(v: unknown): string[] {
  if (typeof v === "string") return v.trim() ? [v] : [];
  if (!Array.isArray(v)) return [];
  return v.filter((x): x is string => typeof x === "string" && x.trim() !== "");
}

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

export function capText(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…[truncated ${text.length - maxChars} of ${text.length} characters]`;
}

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EngineTimeoutError";
  }
}

/**
 * Settles with `work`, or rejects with the signal's reason as soon as it aborts. `work` itself keeps running (it may
 * not take a signal, e.g. a first-time embedding model download); its later rejection is swallowed.
 */
export function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => {});
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([work, aborted]).finally(() => signal.removeEventListener("abort", onAbort as () => void));
}

/** Rejects with TimeoutError when `work` does not settle within `ms`; the timer never keeps the process alive. */
export function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(`${what} did not answer within ${ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`}`)), ms);
    timer.unref?.();
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
