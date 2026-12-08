// Fallback triggers, benching with retry-after and the rate-limit header windows follow the design of
// Hermes Agent (agent/rate_limit_tracker.py, fallback providers), ported to TypeScript.
// MIT License, Copyright (c) 2025 Nous Research.
import { APICallError, RetryError } from "ai";
import type { ProviderStatus } from "@teambot/contracts";
import { messageOf, type FailureKind } from "./errors.ts";

export interface Classified {
  kind: FailureKind;
  status?: number;
  retryAfterMs?: number;
  headers?: Record<string, string>;
  message: string;
}

/** Errors that move the chain on to the next model. Bad requests and user aborts do not. */
export const FALLBACK_KINDS: ReadonlySet<FailureKind> = new Set(["rate-limit", "server", "timeout", "network", "auth", "not-found"]);

const NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EPIPE", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"]);

function causeChain(e: unknown): unknown[] {
  const out: unknown[] = [];
  let cur: unknown = e;
  for (let i = 0; i < 6 && cur !== undefined && cur !== null; i++) {
    out.push(cur);
    cur = (cur as { cause?: unknown }).cause;
  }
  return out;
}

function statusKind(status: number): FailureKind | undefined {
  if (status === 429) return "rate-limit";
  if (status === 401 || status === 403) return "auth";
  if (status === 404) return "not-found";
  if (status === 408) return "timeout";
  if (status >= 500 && status < 600) return "server";
  if (status >= 400 && status < 500) return "bad-request";
  return undefined;
}

/** Error `type`s that providers send inside an HTTP 200 event stream (Anthropic, OpenAI, OpenRouter). */
const STREAM_ERROR_TYPES: Readonly<Record<string, FailureKind>> = {
  rate_limit_error: "rate-limit",
  rate_limit_exceeded: "rate-limit",
  overloaded_error: "server",
  api_error: "server",
  server_error: "server",
  authentication_error: "auth",
  permission_error: "auth",
  not_found_error: "not-found",
  invalid_request_error: "bad-request",
};

export function classifyError(e: unknown, userSignal?: AbortSignal): Classified {
  if (userSignal?.aborted) return { kind: "aborted", message: "aborted by caller" };
  const err = RetryError.isInstance(e) ? e.lastError : e;
  const message = messageOf(err);
  if (APICallError.isInstance(err)) {
    const status = err.statusCode;
    const headers = err.responseHeaders ?? {};
    const base = { message, headers, ...(status !== undefined ? { status } : {}) };
    const retryAfterMs = retryAfterFrom(headers);
    const kind = status === undefined ? "network" : statusKind(status);
    if (kind) return { ...base, kind, ...(retryAfterMs !== undefined && (kind === "rate-limit" || kind === "server") ? { retryAfterMs } : {}) };
  }
  for (const c of causeChain(err)) {
    if (typeof c !== "object") continue;
    const o = c as { name?: unknown; code?: unknown; statusCode?: unknown; status?: unknown; type?: unknown };
    if (o.name === "TimeoutError") return { kind: "timeout", message };
    if (o.name === "AbortError") return { kind: "timeout", message };
    if (typeof o.code === "string" && NETWORK_CODES.has(o.code)) return { kind: "network", message };
    const status = [o.statusCode, o.status, o.code].find((v): v is number => typeof v === "number" && v >= 400 && v < 600);
    const kind = (status !== undefined ? statusKind(status) : undefined) ?? (typeof o.type === "string" ? STREAM_ERROR_TYPES[o.type] : undefined);
    if (kind) return { kind, message, ...(status !== undefined ? { status } : {}) };
  }
  if (err instanceof TypeError && /fetch failed|network/i.test(err.message)) return { kind: "network", message };
  return { kind: "unknown", message };
}

const MAX_WAIT_MS = 60 * 60 * 1000;

/** retry-after-ms, retry-after (seconds or HTTP date), capped at one hour. */
export function retryAfterFrom(headers: Record<string, string | undefined>, now = Date.now()): number | undefined {
  const h = lower(headers);
  const ms = Number(h["retry-after-ms"]);
  if (h["retry-after-ms"] !== undefined && Number.isFinite(ms) && ms >= 0) return Math.min(ms, MAX_WAIT_MS);
  const ra = h["retry-after"];
  if (ra === undefined) return undefined;
  const secs = Number(ra);
  if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, MAX_WAIT_MS);
  const at = Date.parse(ra);
  return Number.isFinite(at) ? Math.min(Math.max(0, at - now), MAX_WAIT_MS) : undefined;
}

function lower(headers: Record<string, string | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(headers)) out[k.toLowerCase()] = v;
  return out;
}

/** "1h2m3.5s", "6m0s", "250ms" (OpenAI reset headers) -> milliseconds. */
export function parseDurationMs(v: string): number | undefined {
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let total = 0;
  let matched = "";
  for (const m of v.matchAll(re)) {
    const n = Number(m[1]);
    total += m[2] === "h" ? n * 3_600_000 : m[2] === "m" ? n * 60_000 : m[2] === "s" ? n * 1000 : n;
    matched += m[0];
  }
  return matched.length > 0 && matched === v.trim() ? total : undefined;
}

function resetToIso(v: string | undefined, now: number): string | undefined {
  if (!v) return undefined;
  const asDate = Date.parse(v);
  if (/^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(asDate)) return new Date(asDate).toISOString();
  const dur = parseDurationMs(v);
  if (dur !== undefined) return new Date(now + dur).toISOString();
  const secs = Number(v);
  if (Number.isFinite(secs)) return new Date(secs > 1e9 ? secs * 1000 : now + secs * 1000).toISOString();
  return undefined;
}

type Window = ProviderStatus["usageWindows"][number];

/** Rate-limit windows from Anthropic (anthropic-ratelimit-*), OpenAI/xAI/OpenRouter (x-ratelimit-*) headers. */
export function windowsFromHeaders(headers: Record<string, string | undefined>, now = Date.now()): Window[] {
  const h = lower(headers);
  const out: Window[] = [];
  const add = (name: string, limit?: string, remaining?: string, reset?: string) => {
    const l = Number(limit);
    const r = Number(remaining);
    if (!limit || !remaining || !Number.isFinite(l) || !Number.isFinite(r) || l <= 0) return;
    const resetsAt = resetToIso(reset, now);
    out.push({ name, usedFraction: Math.min(1, Math.max(0, (l - r) / l)), ...(resetsAt ? { resetsAt } : {}) });
  };
  for (const kind of ["requests", "tokens", "input-tokens", "output-tokens"]) {
    add(kind, h[`anthropic-ratelimit-${kind}-limit`], h[`anthropic-ratelimit-${kind}-remaining`], h[`anthropic-ratelimit-${kind}-reset`]);
  }
  for (const kind of ["requests", "tokens"]) {
    add(kind, h[`x-ratelimit-limit-${kind}`], h[`x-ratelimit-remaining-${kind}`], h[`x-ratelimit-reset-${kind}`]);
  }
  if (out.length === 0) add("requests", h["x-ratelimit-limit"], h["x-ratelimit-remaining"], h["x-ratelimit-reset"]);
  return out;
}

interface Bench {
  until: number;
  kind: FailureKind;
}

const DEFAULT_BENCH_MS: Partial<Record<FailureKind, number>> = {
  "rate-limit": 60_000,
  server: 30_000,
  timeout: 30_000,
  network: 15_000,
  "not-found": 10 * 60_000,
  auth: 5 * 60_000,
};

/**
 * In-memory circuit breaker per model ref (rate limits, 5xx, timeouts, rejected keys) and per provider (network).
 * Benched candidates are skipped until their wait passes, so a limited model is not hammered.
 */
export class HealthBook {
  private models = new Map<string, Bench>();
  private providers = new Map<string, Bench>();
  private windows = new Map<string, { at: number; windows: Window[] }>();
  private lastError = new Map<string, { kind: FailureKind; at: number }>();
  private now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  /** Returns the bench end (ms) or undefined when the failure does not bench. */
  recordFailure(model: string, provider: string, c: Classified): number | undefined {
    const t = this.now();
    this.lastError.set(provider, { kind: c.kind, at: t });
    if (c.headers) this.recordHeaders(provider, c.headers);
    const wait = c.retryAfterMs ?? DEFAULT_BENCH_MS[c.kind];
    if (wait === undefined) return undefined;
    const bench = { until: t + wait, kind: c.kind };
    if (c.kind === "network") this.providers.set(provider, bench);
    else this.models.set(model, bench);
    return bench.until;
  }

  recordSuccess(model: string, provider: string, headers?: Record<string, string>): void {
    this.models.delete(model);
    this.providers.delete(provider);
    this.lastError.delete(provider);
    if (headers) this.recordHeaders(provider, headers);
  }

  private recordHeaders(provider: string, headers: Record<string, string>): void {
    const w = windowsFromHeaders(headers, this.now());
    if (w.length > 0) this.windows.set(provider, { at: this.now(), windows: w });
  }

  benched(model: string, provider: string): Bench | undefined {
    const t = this.now();
    for (const [map, key] of [[this.providers, provider], [this.models, model]] as const) {
      const b = map.get(key);
      if (b && b.until > t) return b;
      if (b) map.delete(key);
    }
    return undefined;
  }

  providerBench(provider: string): Bench | undefined {
    const b = this.providers.get(provider);
    if (b && b.until > this.now()) return b;
    let latest: Bench | undefined;
    for (const [model, mb] of this.models) {
      if (model.startsWith(`${provider}:`) && mb.until > this.now() && (!latest || mb.until > latest.until)) latest = mb;
    }
    return latest;
  }

  /** Windows whose reset time has passed are dropped: their used fraction no longer holds. */
  usageWindows(provider: string): Window[] {
    const t = this.now();
    return (this.windows.get(provider)?.windows ?? []).filter((w) => !w.resetsAt || Date.parse(w.resetsAt) > t);
  }

  lastFailure(provider: string): FailureKind | undefined {
    return this.lastError.get(provider)?.kind;
  }
}
