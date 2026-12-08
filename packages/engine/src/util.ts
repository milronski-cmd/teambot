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

export function addUsage(total: Usage, add: Partial<Usage> | undefined): Usage {
  if (!add) return total;
  return {
    inputTokens: total.inputTokens + (add.inputTokens ?? 0),
    outputTokens: total.outputTokens + (add.outputTokens ?? 0),
    cachedInputTokens: total.cachedInputTokens + (add.cachedInputTokens ?? 0),
    costUsd: total.costUsd + (add.costUsd ?? 0),
  };
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : stableStringify(err);
}

/** Caps a tool output for the model; large outputs become a truncated JSON string. */
export function capOutput(output: unknown, maxChars: number): unknown {
  const text = typeof output === "string" ? output : stableStringify(output);
  if (text.length <= maxChars) return output;
  return `${text.slice(0, maxChars)}\n…[truncated ${text.length - maxChars} of ${text.length} characters]`;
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
