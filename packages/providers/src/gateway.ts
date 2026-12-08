import { embedMany, jsonSchema, Output, streamText, type EmbeddingModel, type LanguageModel, type LanguageModelUsage } from "ai";
import type {
  BudgetService,
  EventBus,
  GenerateChunk,
  GenerateRequest,
  ModelChoice,
  ModelGateway,
  ModelRef,
  ModelRole,
  ProviderStatus,
  RoutingPolicy,
  Usage,
} from "@teambot/contracts";
import { createTransformersEmbedder, type EmbedKind, type LocalEmbedder } from "./embeddings.ts";
import {
  BudgetExceededError,
  InvalidModelRefError,
  ModelStreamError,
  ModelUnavailableError,
  NoModelForRoleError,
  PausedForModel,
  RequiresDriverError,
  StructuredOutputError,
  messageOf,
  type CandidateFailure,
  type FailureKind,
} from "./errors.ts";
import { defaultEmbeddingModel, defaultLanguageModel, type ProviderAuth } from "./factories.ts";
import { classifyError, FALLBACK_KINDS, HealthBook } from "./health.ts";
import { preparePrompt, type PreparedPrompt } from "./messages.ts";
import {
  baseModelOf,
  BUILTIN_PROVIDERS,
  DEFAULT_EMBEDDING_MODEL,
  needsKey,
  parseModelRef,
  providerLabel,
  type EmbedderModelRef,
  type ExecutableModelRef,
  type ParsedModelRef,
  type ProviderSettings,
} from "./model-ref.ts";
import { costUsd, priceFor, type PriceList } from "./pricing.ts";

export interface ModelGatewayDeps {
  /** Routing per role (from settings). Read on every call, so changes apply without a restart. */
  getRouting: () => RoutingPolicy | Promise<RoutingPolicy>;
  /**
   * Vault lookup by provider id ("anthropic", "openrouter", "openai-compatible:<origin>", a custom id).
   * The secret's `apiKey` (or `key`) field is used. Keys are never logged or put in events.
   */
  getSecret?: (providerId: string) => Promise<Record<string, string> | undefined>;
  /** Settings.providers: enabled flags, base URL overrides and custom OpenAI-compatible endpoints. */
  getProviders?: () => Record<string, ProviderSettings> | Promise<Record<string, ProviderSettings>>;
  /** Fallback, pause and unknown-price notices are published as "system" events. */
  events?: EventBus;
  /** When set and the request has an agentId: allow() is checked before and record() called after each call. */
  budget?: BudgetService;
  /** Operator price overrides, keyed "<provider>:<model>" or "<model>". */
  prices?: PriceList;
  /** Replaces model construction (tests inject ai/test mocks). Return undefined to use the default. */
  languageModel?: (p: ExecutableModelRef, auth: ProviderAuth) => LanguageModel | undefined;
  embeddingModel?: (p: ExecutableModelRef, auth: ProviderAuth) => EmbeddingModel | undefined;
  /** Default: transformers.js, models cached under <TEAMBOT_HOME>/models. */
  localEmbedder?: LocalEmbedder;
  /** Used by status() to probe local endpoints (GET <baseUrl>/models). */
  fetch?: typeof fetch;
  now?: () => number;
  /** SDK retries on the last candidate of a chain; earlier candidates fail over without retrying. Default 2. */
  maxRetries?: number;
  timeouts?: { firstChunkMs?: number; chunkMs?: number; probeMs?: number };
}

/**
 * CONTRACT-PROPOSAL: GenerateRequest.choice — the agent's own ModelChoice (AgentDefinition.model) with its
 * fallback chain and pause flag. Today a request carries only `model` (one ref, no fallback) or `role`.
 */
export interface GatewayRequest extends GenerateRequest {
  choice?: ModelChoice;
}

/** CONTRACT-PROPOSAL: embed() should say which model produced the vectors (spaces differ per model). */
export interface EmbedResult {
  vectors: number[][];
  model: ModelRef;
}

export interface ProvidersModelGateway extends ModelGateway {
  stream(req: GatewayRequest): AsyncIterable<GenerateChunk>;
  generate(req: GatewayRequest): Promise<{ text: string; json?: unknown; usage: Usage; model: ModelRef }>;
  /** CONTRACT-PROPOSAL: `kind` ("query" | "passage") for asymmetric embedding models such as E5. */
  embed(texts: string[], opts?: { kind?: EmbedKind }): Promise<number[][]>;
  embedDetailed(texts: string[], opts?: { kind?: EmbedKind }): Promise<EmbedResult>;
}

/**
 * Roles without their own ModelChoice borrow from these, in order. cheap, local and embedding never
 * borrow: background work must not silently run on the expensive main model (Hermes spent 603M tokens
 * that way). vision is not inherited because the act/plan model may not read images.
 */
export const ROLE_INHERITANCE: Readonly<Partial<Record<ModelRole, readonly ModelRole[]>>> = {
  plan: ["act"],
  act: ["plan"],
  critic: ["plan", "act"],
};

interface Plan {
  role: ModelRole | undefined;
  primary: ModelRef;
  candidates: ModelRef[];
  pause: boolean;
}

type Availability = { ok: true; auth: ProviderAuth } | { ok: false; kind: FailureKind; message: string; retryAt?: string };

const DEFAULT_FIRST_CHUNK_MS = 120_000;
const DEFAULT_CHUNK_MS = 60_000;
const DEFAULT_PROBE_MS = 1500;

function normalizeChoice(c: { primary: ModelRef; fallback?: ModelRef[]; pauseInsteadOfWeakerFallback?: boolean }): { primary: ModelRef; fallback: ModelRef[]; pause: boolean } {
  return { primary: c.primary, fallback: c.fallback ?? [], pause: c.pauseInsteadOfWeakerFallback ?? false };
}

export function choiceForRole(policy: RoutingPolicy, role: ModelRole): ModelChoice | undefined {
  const own = policy.roles?.[role];
  if (own) return own;
  for (const parent of ROLE_INHERITANCE[role] ?? []) {
    const inherited = policy.roles?.[parent];
    if (inherited) return inherited;
  }
  return undefined;
}

const isWeaker = (primary: ParsedModelRef, candidate: ParsedModelRef): boolean => baseModelOf(primary) !== baseModelOf(candidate);

function finishReason(r: string): Extract<GenerateChunk, { type: "finish" }>["reason"] {
  if (r === "tool-calls" || r === "length" || r === "stop") return r;
  if (r === "error" || r === "content-filter" || r === "interrupted") return "error";
  return "stop";
}

function timeoutError(): Error {
  const e = new Error("model call timed out");
  e.name = "TimeoutError";
  return e;
}

/** Strips Markdown code fences some models put around JSON despite structured-output mode. */
export function parseJsonText(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const body = fenced?.[1] ?? trimmed;
  try {
    return JSON.parse(body);
  } catch (err) {
    throw new StructuredOutputError(text, err);
  }
}

export function createModelGateway(deps: ModelGatewayDeps): ProvidersModelGateway {
  const now = deps.now ?? Date.now;
  const health = new HealthBook(now);
  const localEmbedder = deps.localEmbedder ?? createTransformersEmbedder();
  const warnedPrices = new Set<string>();

  const providersNow = async (): Promise<Record<string, ProviderSettings>> => (deps.getProviders ? await deps.getProviders() : {});

  async function apiKey(providerId: string): Promise<string | undefined> {
    const s = await deps.getSecret?.(providerId);
    const k = s?.apiKey ?? s?.key;
    return k && k.trim() ? k.trim() : undefined;
  }

  function notify(level: "info" | "warn" | "error", message: string, req?: { agentId?: string | undefined; runId?: string | undefined }): void {
    if (!deps.events) return;
    try {
      deps.events.publish({ type: "system", data: { level, message }, ...(req?.agentId ? { agentId: req.agentId } : {}), ...(req?.runId ? { runId: req.runId } : {}) });
    } catch {
      // A notice must never break a model call.
    }
  }

  async function availability(p: ExecutableModelRef, providers: Record<string, ProviderSettings>): Promise<Availability> {
    if (providers[p.provider]?.enabled === false) return { ok: false, kind: "disabled", message: `${p.provider} is disabled` };
    const bench = health.benched(p.ref, p.provider);
    if (bench) return { ok: false, kind: "benched", message: `benched after ${bench.kind}`, retryAt: new Date(bench.until).toISOString() };
    const key = await apiKey(p.provider);
    if (!key && needsKey(p)) return { ok: false, kind: "no-key", message: `no API key for ${p.provider}` };
    return { ok: true, auth: key ? { apiKey: key } : {} };
  }

  async function planFor(req: GatewayRequest): Promise<Plan> {
    if (req.model) return { role: req.role, primary: req.model, candidates: [req.model], pause: false };
    if (req.choice) {
      const c = normalizeChoice(req.choice);
      return { role: req.role, primary: c.primary, candidates: [c.primary, ...c.fallback], pause: c.pause };
    }
    const role = req.role ?? "act";
    const choice = choiceForRole(await deps.getRouting(), role);
    if (!choice) throw new NoModelForRoleError(role);
    const c = normalizeChoice(choice);
    return { role, primary: c.primary, candidates: [c.primary, ...c.fallback], pause: c.pause };
  }

  async function embeddingPlan(): Promise<Plan> {
    const choice = (await deps.getRouting()).roles?.embedding;
    const c = choice ? normalizeChoice(choice) : { primary: DEFAULT_EMBEDDING_MODEL, fallback: [], pause: false };
    return { role: "embedding", primary: c.primary, candidates: [c.primary, ...c.fallback], pause: c.pause };
  }

  function pausedFor(plan: Plan, failures: CandidateFailure[]): PausedForModel {
    const first = failures[0];
    return new PausedForModel({
      model: plan.primary,
      ...(plan.role ? { role: plan.role } : {}),
      reason: first?.kind ?? "unknown",
      ...(first?.retryAt ? { retryAt: first.retryAt } : {}),
      skipped: failures.map((f) => f.model),
    });
  }

  function toUsage(u: LanguageModelUsage | undefined, p: ExecutableModelRef, req: GatewayRequest): Usage {
    const inputTokens = u?.inputTokens ?? 0;
    const outputTokens = u?.outputTokens ?? 0;
    const cachedInputTokens = Math.min(u?.inputTokenDetails?.cacheReadTokens ?? 0, inputTokens);
    const price = priceFor(p, deps.prices, new Date(now()));
    if (!price && !warnedPrices.has(p.ref)) {
      warnedPrices.add(p.ref);
      notify("warn", `No price known for ${p.ref}; its cost is counted as 0. Add it to the price overrides.`, req);
    }
    return { inputTokens, outputTokens, cachedInputTokens, costUsd: price ? costUsd(price, { inputTokens, outputTokens, cachedInputTokens }) : 0 };
  }

  async function* callModel(model: LanguageModel, p: ExecutableModelRef, prompt: PreparedPrompt, req: GatewayRequest, isLast: boolean): AsyncGenerator<GenerateChunk> {
    const result = streamText({
      model,
      ...(prompt.instructions ? { instructions: prompt.instructions } : {}),
      messages: prompt.messages,
      ...(prompt.tools ? { tools: prompt.tools } : {}),
      ...(req.responseSchema ? { output: Output.object({ schema: jsonSchema(req.responseSchema) }) } : {}),
      ...(req.maxOutputTokens !== undefined ? { maxOutputTokens: req.maxOutputTokens } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.signal ? { abortSignal: req.signal } : {}),
      maxRetries: isLast ? (deps.maxRetries ?? 2) : 0,
      timeout: { firstChunkMs: deps.timeouts?.firstChunkMs ?? DEFAULT_FIRST_CHUNK_MS, chunkMs: deps.timeouts?.chunkMs ?? DEFAULT_CHUNK_MS },
      onError: () => {},
    });
    let finish: { reason: string; usage: LanguageModelUsage } | undefined;
    for await (const part of result.fullStream) {
      switch (part.type) {
        case "text-delta":
          if (part.text) yield { type: "text", delta: part.text };
          break;
        case "reasoning-delta":
          if (part.text) yield { type: "reasoning", delta: part.text };
          break;
        case "tool-call": {
          const input = part.input && typeof part.input === "object" && !Array.isArray(part.input) ? (part.input as Record<string, unknown>) : {};
          yield { type: "tool-call", callId: part.toolCallId, toolId: prompt.toolIds.get(part.toolName) ?? part.toolName, input };
          break;
        }
        case "error":
          throw part.error instanceof Error ? part.error : new Error(messageOf(part.error), { cause: part.error });
        case "abort":
          throw req.signal?.aborted ? req.signal.reason : timeoutError();
        case "finish":
          finish = { reason: part.finishReason, usage: part.totalUsage };
          break;
      }
    }
    if (!finish) throw new Error(`${p.ref} ended its stream without a finish`);
    const headers = await result.response.then((r) => r.headers, () => undefined);
    health.recordSuccess(p.ref, p.provider, headers);
    const usage = toUsage(finish.usage, p, req);
    if (deps.budget && req.agentId) deps.budget.record(req.agentId, usage, req.runId);
    yield { type: "finish", reason: finishReason(finish.reason), usage, model: p.ref };
  }

  async function* stream(req: GatewayRequest): AsyncGenerator<GenerateChunk> {
    if (deps.budget && req.agentId && !deps.budget.allow(req.agentId)) throw new BudgetExceededError(req.agentId);
    const plan = await planFor(req);
    const providers = await providersNow();
    const primary = parseModelRef(plan.primary, providers);
    const prompt = await preparePrompt(req);
    const failures: CandidateFailure[] = [];

    for (let i = 0; i < plan.candidates.length; i++) {
      const ref = plan.candidates[i]!;
      const p = i === 0 ? primary : parseModelRef(ref, providers);
      if (i > 0 && plan.pause && isWeaker(primary, p)) {
        const paused = pausedFor(plan, failures);
        notify("warn", `${plan.primary} unavailable (${paused.reason}); paused instead of falling back to ${ref}`, req);
        throw paused;
      }
      if (p.kind === "driver") throw new RequiresDriverError(ref);
      if (p.kind === "embedder") throw new InvalidModelRefError(ref, "an embedding model cannot generate text");
      const avail = await availability(p, providers);
      if (!avail.ok) {
        failures.push({ model: ref, kind: avail.kind, message: avail.message, ...(avail.retryAt ? { retryAt: avail.retryAt } : {}) });
        continue;
      }
      const model = deps.languageModel?.(p, avail.auth) ?? defaultLanguageModel(p, avail.auth);
      let emitted = false;
      try {
        for await (const chunk of callModel(model, p, prompt, req, i === plan.candidates.length - 1)) {
          emitted = true;
          yield chunk;
        }
        return;
      } catch (err) {
        const c = classifyError(err, req.signal);
        if (c.kind === "aborted") throw err;
        if (emitted) {
          if (FALLBACK_KINDS.has(c.kind)) health.recordFailure(ref, p.provider, c);
          throw new ModelStreamError(ref, c.kind, err);
        }
        if (!FALLBACK_KINDS.has(c.kind)) throw err;
        const until = health.recordFailure(ref, p.provider, c);
        failures.push({ model: ref, kind: c.kind, message: c.message, ...(until ? { retryAt: new Date(until).toISOString() } : {}) });
        const next = plan.candidates[i + 1];
        notify("warn", next ? `${ref} failed (${c.kind}); trying ${next}` : `${ref} failed (${c.kind}); no fallback left`, req);
      }
    }
    if (plan.pause && failures.length > 0) throw pausedFor(plan, failures);
    throw new ModelUnavailableError(plan.role, failures);
  }

  async function generate(req: GatewayRequest): Promise<{ text: string; json?: unknown; usage: Usage; model: ModelRef }> {
    let text = "";
    let finish: Extract<GenerateChunk, { type: "finish" }> | undefined;
    for await (const chunk of stream(req)) {
      if (chunk.type === "text") text += chunk.delta;
      else if (chunk.type === "finish") finish = chunk;
    }
    if (!finish) throw new Error("model stream ended without a finish");
    if (req.responseSchema) return { text, json: parseJsonText(text), usage: finish.usage, model: finish.model };
    return { text, usage: finish.usage, model: finish.model };
  }

  async function embedDetailed(texts: string[], opts: { kind?: EmbedKind } = {}): Promise<EmbedResult> {
    const plan = await embeddingPlan();
    if (texts.length === 0) return { vectors: [], model: plan.primary };
    const providers = await providersNow();
    const primary = parseModelRef(plan.primary, providers);
    const failures: CandidateFailure[] = [];
    for (let i = 0; i < plan.candidates.length; i++) {
      const ref = plan.candidates[i]!;
      const p = i === 0 ? primary : parseModelRef(ref, providers);
      if (i > 0 && plan.pause && isWeaker(primary, p)) throw pausedFor(plan, failures);
      if (p.kind === "driver") throw new InvalidModelRefError(ref, "an agent CLI cannot embed text");
      try {
        if (p.kind === "embedder") {
          return { vectors: await localEmbedder.embed(p.modelId, texts, opts.kind ?? "query"), model: ref };
        }
        const avail = await availability(p, providers);
        if (!avail.ok) {
          failures.push({ model: ref, kind: avail.kind, message: avail.message, ...(avail.retryAt ? { retryAt: avail.retryAt } : {}) });
          continue;
        }
        const model = deps.embeddingModel?.(p, avail.auth) ?? defaultEmbeddingModel(p, avail.auth);
        const r = await embedMany({ model, values: texts, maxRetries: i === plan.candidates.length - 1 ? (deps.maxRetries ?? 2) : 0 });
        health.recordSuccess(ref, p.provider);
        return { vectors: r.embeddings, model: ref };
      } catch (err) {
        const c = classifyError(err);
        if (p.kind !== "embedder" && !FALLBACK_KINDS.has(c.kind)) throw err;
        if (p.kind !== "embedder") health.recordFailure(ref, p.provider, c);
        failures.push({ model: ref, kind: c.kind, message: c.message });
        const next = plan.candidates[i + 1];
        if (next) notify("warn", `Embedding model ${ref} failed (${c.kind}); using ${next}. Its vectors are not comparable with ${ref} vectors.`);
      }
    }
    if (plan.pause && failures.length > 0) throw pausedFor(plan, failures);
    throw new ModelUnavailableError("embedding", failures);
  }

  async function resolve(role: ModelRole): Promise<ModelRef> {
    const plan = role === "embedding" ? await embeddingPlan() : await planFor({ role, messages: [] });
    const providers = await providersNow();
    const primary = parseModelRef(plan.primary, providers);
    const failures: CandidateFailure[] = [];
    for (let i = 0; i < plan.candidates.length; i++) {
      const ref = plan.candidates[i]!;
      const p = i === 0 ? primary : parseModelRef(ref, providers);
      if (i > 0 && plan.pause && isWeaker(primary, p)) throw pausedFor(plan, failures);
      if (p.kind === "driver" || p.kind === "embedder") return ref;
      const avail = await availability(p, providers);
      if (avail.ok) return ref;
      failures.push({ model: ref, kind: avail.kind, message: avail.message, ...(avail.retryAt ? { retryAt: avail.retryAt } : {}) });
    }
    if (plan.pause && failures.length > 0) throw pausedFor(plan, failures);
    throw new ModelUnavailableError(role, failures);
  }

  async function probe(baseUrl: string, key: string | undefined): Promise<"ok" | "auth-failed" | "unreachable"> {
    const f = deps.fetch ?? fetch;
    try {
      const res = await f(`${baseUrl}/models`, {
        signal: AbortSignal.timeout(deps.timeouts?.probeMs ?? DEFAULT_PROBE_MS),
        ...(key ? { headers: { authorization: `Bearer ${key}` } } : {}),
      });
      await res.body?.cancel().catch(() => {});
      if (res.ok) return "ok";
      return res.status === 401 || res.status === 403 ? "auth-failed" : "unreachable";
    } catch {
      return "unreachable";
    }
  }

  async function status(): Promise<ProviderStatus[]> {
    const providers = await providersNow();
    const policy = await deps.getRouting();
    const seen = new Map<string, ExecutableModelRef | EmbedderModelRef>();
    const embedderModels = new Set<string>();
    const consider = (ref: ModelRef) => {
      let p: ParsedModelRef;
      try {
        p = parseModelRef(ref, providers);
      } catch {
        return;
      }
      if (p.kind === "driver") return;
      if (p.kind === "embedder") embedderModels.add(p.modelId);
      if (!seen.has(p.provider)) seen.set(p.provider, p);
    };
    for (const [id, s] of Object.entries(providers)) {
      if (BUILTIN_PROVIDERS[id] || (s.compatible === "openai" && s.baseUrl)) consider(`${id}:status`);
    }
    for (const choice of Object.values(policy.roles ?? {})) {
      if (!choice) continue;
      for (const ref of [choice.primary, ...(choice.fallback ?? [])]) consider(ref);
    }
    if (!policy.roles?.embedding) consider(DEFAULT_EMBEDDING_MODEL);

    return Promise.all(
      [...seen.values()].map(async (p): Promise<ProviderStatus> => {
        const label = providerLabel(p.provider, providers[p.provider]);
        const usageWindows = health.usageWindows(p.provider);
        if (p.kind === "embedder") {
          const failed = [...embedderModels].map((m) => localEmbedder.state(m)).find((s) => s.startsWith("load-failed"));
          return { id: p.provider, kind: "local", label, available: !failed, detail: failed ?? [...embedderModels].map((m) => `${m}: ${localEmbedder.state(m)}`).join(", "), usageWindows };
        }
        if (providers[p.provider]?.enabled === false) return { id: p.provider, kind: p.kind, label, available: false, detail: "disabled", usageWindows };
        const key = await apiKey(p.provider);
        if (needsKey(p) && !key) return { id: p.provider, kind: p.kind, label, available: false, detail: "no-key", usageWindows };
        if (health.lastFailure(p.provider) === "auth") return { id: p.provider, kind: p.kind, label, available: false, detail: "auth-failed", usageWindows };
        const bench = health.providerBench(p.provider);
        if (bench) return { id: p.provider, kind: p.kind, label, available: false, detail: `${bench.kind} until ${new Date(bench.until).toISOString()}`, usageWindows };
        if (p.kind === "local" && p.baseUrl) {
          const probed = await probe(p.baseUrl, key);
          return { id: p.provider, kind: "local", label, available: probed === "ok", detail: probed, usageWindows };
        }
        return { id: p.provider, kind: p.kind, label, available: true, detail: "ok", usageWindows };
      }),
    );
  }

  return {
    stream,
    generate,
    embed: async (texts, opts) => (await embedDetailed(texts, opts)).vectors,
    embedDetailed,
    resolve,
    status,
  };
}
