import { APICallError } from "ai";
import { MockLanguageModelV4, MockEmbeddingModelV4, convertArrayToReadableStream } from "ai/test";
import type { LanguageModelV4StreamPart } from "@ai-sdk/provider";
import { PROVIDER_KEY_FIELD, providerLoginId, type BudgetService, type EventBus, type RoutingPolicy, type TeamBotEvent, type Usage, type UsageMeta } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createModelGateway, type ModelGatewayDeps, type LocalEmbedder } from "../src/index.ts";

export const usage = (input = 1000, output = 500, cached = 0) => ({
  inputTokens: { total: input, noCache: input - cached, cacheRead: cached, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
});

export function textParts(text: string, opts: { input?: number; output?: number; cached?: number; reason?: "stop" | "length" } = {}): LanguageModelV4StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t" },
    ...text.split(/(?<= )/).map((delta) => ({ type: "text-delta" as const, id: "t", delta })),
    { type: "text-end", id: "t" },
    { type: "finish", usage: usage(opts.input, opts.output, opts.cached), finishReason: { unified: opts.reason ?? "stop", raw: undefined } },
  ];
}

export function apiError(statusCode: number, headers: Record<string, string> = {}): APICallError {
  return new APICallError({ message: `HTTP ${statusCode}`, url: "https://example.invalid/v1", requestBodyValues: {}, statusCode, responseHeaders: headers, isRetryable: statusCode === 429 || statusCode >= 500 });
}

export interface ScriptedModel {
  model: MockLanguageModelV4;
  calls: number;
}

/** A mock model whose doStream follows the script: parts to stream, or an error to throw. */
export function scripted(id: string, steps: (LanguageModelV4StreamPart[] | Error | (() => ReadableStream<LanguageModelV4StreamPart>))[], headers?: Record<string, string>): ScriptedModel {
  const s: ScriptedModel = { calls: 0, model: undefined as unknown as MockLanguageModelV4 };
  s.model = new MockLanguageModelV4({
    provider: id.split(":")[0],
    modelId: id,
    doStream: async () => {
      const step = steps[Math.min(s.calls, steps.length - 1)];
      s.calls++;
      if (step instanceof Error) throw step;
      const stream = typeof step === "function" ? step() : convertArrayToReadableStream(step!);
      return { stream, ...(headers ? { response: { headers } } : {}) };
    },
  });
  return s;
}

export function memoryBus(): { bus: EventBus; events: TeamBotEvent[] } {
  const bus = new EventLog(Db.memory());
  const events: TeamBotEvent[] = [];
  bus.subscribe((e) => events.push(e));
  return { bus, events };
}

type BudgetRecord = { agentId: string; usage: Usage; runId?: string | undefined; meta?: UsageMeta | undefined };

export function fakeBudget(allowed: boolean | ((estimateUsd: number) => boolean) = true): BudgetService & { records: BudgetRecord[]; estimates: number[] } {
  const records: BudgetRecord[] = [];
  const estimates: number[] = [];
  return {
    records,
    estimates,
    record: (agentId, u, runId, meta) => void records.push({ agentId, usage: u, runId, ...(meta ? { meta } : {}) }),
    allow: (_agentId, estimateUsd = 0) => {
      estimates.push(estimateUsd);
      return typeof allowed === "function" ? allowed(estimateUsd) : allowed;
    },
    spent: () => records.reduce((n, r) => n + r.usage.costUsd, 0),
    usage: () => ({
      usd: records.reduce((n, r) => n + r.usage.costUsd, 0),
      tokens: records.reduce((n, r) => n + r.usage.inputTokens + r.usage.outputTokens, 0),
      subscriptionTokens: records.reduce((n, r) => n + (r.meta?.billing === "subscription" ? r.usage.inputTokens + r.usage.outputTokens : 0), 0),
      turns: records.reduce((n, r) => n + (r.meta?.turns ?? 0), 0),
    }),
  };
}

export function fakeEmbedder(dim = 4): LocalEmbedder & { calls: { modelId: string; texts: string[]; kind: string }[]; fail?: Error } {
  const e = {
    calls: [] as { modelId: string; texts: string[]; kind: string }[],
    fail: undefined as Error | undefined,
    async embed(modelId: string, texts: string[], kind: "query" | "passage", signal?: AbortSignal) {
      signal?.throwIfAborted();
      e.calls.push({ modelId, texts, kind });
      if (e.fail) throw e.fail;
      return texts.map((t) => Array.from({ length: dim }, (_, i) => (t.length + i) / 10));
    },
    state: () => "loaded",
  };
  return e;
}

export function mockEmbedding(id: string, dim = 3) {
  return new MockEmbeddingModelV4({
    provider: id.split(":")[0],
    modelId: id,
    doEmbed: async ({ values }) => ({ embeddings: values.map(() => Array.from({ length: dim }, () => 0.5)), warnings: [] }),
  });
}

/** Provider keys by provider id, as the vault would hold them under providerLoginId(id). */
export const KEYS: Record<string, string> = {
  anthropic: "sk-ant-test-secret",
  openai: "sk-openai-test-secret",
  openrouter: "sk-or-test-secret",
};

/** A Vault.getSecret over provider keys: login providerLoginId(id), secret { apiKey }. */
export function vaultOf(keys: Record<string, string | undefined>, asked?: string[]): (loginId: string) => Promise<Record<string, string> | undefined> {
  return async (loginId) => {
    asked?.push(loginId);
    for (const [id, key] of Object.entries(keys)) if (key !== undefined && providerLoginId(id) === loginId) return { [PROVIDER_KEY_FIELD]: key };
    return undefined;
  };
}

/** Tests never reach the network: status() key checks and probes get what an offline machine gets. */
export const offlineFetch = (async (url: string | URL | Request) => {
  throw new TypeError(`fetch failed: tests are offline (${String(url)})`);
}) as typeof fetch;

/** A clock the test moves by hand. */
export function manualClock(start = Date.parse("2026-12-09T10:00:00Z")) {
  const c = { t: start, now: () => new Date(c.t), advance: (ms: number) => void (c.t += ms) };
  return c;
}

/** Gateway over scripted mocks; models not in the map make the test fail loudly. */
export function gatewayWith(models: Record<string, ScriptedModel>, routing: RoutingPolicy, extra: Partial<ModelGatewayDeps> = {}) {
  const seenAuth: { ref: string; apiKey?: string | undefined }[] = [];
  const gw = createModelGateway({
    getRouting: () => routing,
    getSecret: vaultOf(KEYS),
    languageModel: (p, auth) => {
      seenAuth.push({ ref: p.ref, apiKey: auth.apiKey });
      const m = models[p.ref];
      if (!m) throw new Error(`test has no mock for ${p.ref}`);
      return m.model;
    },
    localEmbedder: fakeEmbedder(),
    fetch: offlineFetch,
    maxRetries: 0,
    timeouts: { firstChunkMs: 2000, chunkMs: 2000 },
    locale: () => "en",
    ...extra,
  });
  return { gw, seenAuth };
}

export async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

export const user = (text: string) => ({ role: "user" as const, parts: [{ type: "text" as const, text }] });
