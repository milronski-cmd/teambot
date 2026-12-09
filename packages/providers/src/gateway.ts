import { createHash, randomBytes } from "node:crypto";
import { embedMany, jsonSchema, Output, streamText, type EmbeddingModel, type LanguageModel, type LanguageModelUsage } from "ai";
import {
  type Locale,
  PROVIDER_KEY_FIELD,
  providerLoginId,
  ServiceError,
  systemClock,
  type BudgetService,
  type Clock,
  type EmbedKind,
  type Embeddings,
  type EventBus,
  type ChatMessage,
  type ExternalAgentDriver,
  type GenerateChunk,
  type GenerateRequest,
  type LocalEmbeddingStatus,
  type ModelGateway,
  type ModelRef,
  type ModelRole,
  type ProviderState,
  type ProviderStatus,
  type RoutingPolicy,
  type Usage,
  type UsageMeta,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { createTransformersEmbedder, MODEL_HUB_HOST, prefixFor, type LocalEmbedder } from "./embeddings.ts";
import {
  BudgetExceededError,
  InvalidModelRefError,
  InvalidRequestError,
  ModelStreamError,
  ModelUnavailableError,
  PausedForModel,
  RequiresDriverError,
  StructuredOutputError,
  messageOf,
  type CandidateFailure,
  type FailureKind,
} from "./errors.ts";
import { defaultEmbeddingModel, defaultLanguageModel, keyCheckRequest, type ProviderAuth } from "./factories.ts";
import { AUTH_RETRY_MS, classifyError, FALLBACK_KINDS, HealthBook, type HealthSnapshot, type HealthStore } from "./health.ts";
import { preparePrompt, type PreparedPrompt } from "./messages.ts";
import {
  baseModelOf,
  BUILTIN_PROVIDERS,
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_EMBEDDING_MODEL_MB,
  parseModelRef,
  providerLabel,
  type ExecutableModelRef,
  type ParsedModelRef,
  type ProviderSettingsMap,
} from "./model-ref.ts";
import { costUsd, estimateInputTokens, priced, priceFor, tokensForChars, type ModelPrice, type PriceList } from "./pricing.ts";
import { embeddingPlan, planFor, planForRole, withCliSideRoles, type Plan } from "./routing.ts";
import { t } from "./i18n.ts";
import { compileResponseSchema, parseJsonText } from "./structured.ts";

export interface ModelGatewayDeps {
  /** Routing per role (from settings). Read on every call, so changes apply without a restart. */
  getRouting: () => RoutingPolicy | Promise<RoutingPolicy>;
  /**
   * Vault.getSecret. Called with providerLoginId(<provider id>) ("provider-anthropic", "provider-openrouter",
   * "provider-<custom id>", "provider-openai-compatible:<origin>"); the key is the PROVIDER_KEY_FIELD ("apiKey")
   * field. Keys go to the provider client only, never into logs or events.
   */
  getSecret?: (loginId: string) => Promise<Record<string, string> | undefined>;
  /** Settings.providers: enabled flags, base URL overrides, needsKey and custom OpenAI-compatible endpoints. */
  getProviders?: () => ProviderSettingsMap | Promise<ProviderSettingsMap>;
  /** Only "system" notices: a model was benched, work was paused, a price is unknown, usage could not be booked. */
  events?: EventBus;
  /** With an agentId on the request: allow(agentId, estimate) before and record(agentId, usage, runId) after every call. */
  budget?: BudgetService;
  /** The wired CLI/ACP drivers: status() lists them, and resolve/stream skip a driver that is not installed or logged out. */
  drivers?: readonly ExternalAgentDriver[] | (() => readonly ExternalAgentDriver[]);
  /** Directories image parts may be read from (attachments, agent workspaces). Without them no image is read. */
  imageDirs?: readonly string[] | (() => readonly string[]);
  /** Persists benches and rate-limit windows across restarts (table providers_health). */
  db?: Db;
  /** Cache of the default local embedding model; default <TEAMBOT_HOME>/models. */
  modelsDir?: string;
  /**
   * Settings.embeddings.allowModelDownload for the default local embedder: may a missing model be downloaded from the
   * Hugging Face hub? Read on every use. Default true; the composition root passes the person's setting.
   */
  allowModelDownload?: () => boolean;
  /** Operator price overrides, keyed "<provider>:<model>" or "<model>". */
  prices?: PriceList;
  /** Replaces model construction (tests inject ai/test mocks). Return undefined to use the default. */
  languageModel?: (p: ExecutableModelRef, auth: ProviderAuth) => LanguageModel | undefined;
  embeddingModel?: (p: ExecutableModelRef, auth: ProviderAuth) => EmbeddingModel | undefined;
  /** Default: transformers.js, models cached under modelsDir. */
  localEmbedder?: LocalEmbedder;
  /** Used by status() for key checks and local endpoint probes. */
  fetch?: typeof fetch;
  now?: Clock;
  /** Settings.locale: the language of the system notices (CONTRACT-DECISIONS section 16). Default Dutch. */
  locale?: () => Locale;
  /** SDK retries on the last candidate of a chain; earlier candidates fail over without retrying. Default 2. */
  maxRetries?: number;
  timeouts?: { firstChunkMs?: number; chunkMs?: number; probeMs?: number; driverMs?: number };
}

/** The local embedding model for the dashboard: which one, on disk or not, and its one-time download. */
export interface LocalEmbeddingControl {
  status(): Promise<LocalEmbeddingStatus>;
  /** Starts (or retries) the download now; ServiceError 409 "download-off" while downloading is off. */
  download(): Promise<LocalEmbeddingStatus>;
  /**
   * After a settings change and at start: downloading on and the model in use but missing (or failed) starts the
   * download in the background; downloading off aborts a running one. Never waits for the download.
   */
  apply(): Promise<void>;
}

export type ProvidersModelGateway = ModelGateway & { localEmbedding: LocalEmbeddingControl };

type Availability = { ok: true; auth: ProviderAuth; keyHash: string } | { ok: false; kind: FailureKind; message: string; retryAt?: string };

interface DriverCheck {
  state: Extract<ProviderState, "ok" | "not-installed" | "logged-out" | "unreachable">;
  detail?: string;
}

/** Usage booked for a call that ended without the provider's final usage report. */
interface Attempt {
  partial?: Usage;
}

const DEFAULT_FIRST_CHUNK_MS = 120_000;
const DEFAULT_CHUNK_MS = 60_000;
const DEFAULT_PROBE_MS = 1500;
const DEFAULT_DRIVER_MS = 20_000;
const DRIVER_CHECK_TTL_MS = 60_000;
/** A key that worked (a call or a key check) is checked again after this long when status() is asked. */
const KEY_OK_TTL_MS = 6 * 60 * 60_000;

const isWeaker = (primary: ParsedModelRef, candidate: ParsedModelRef): boolean => baseModelOf(primary) !== baseModelOf(candidate);

/** A request's messages as one prompt for an agent CLI's one-shot mode: a lone user message as is, else labelled turns. */
export function driverPrompt(messages: readonly ChatMessage[]): string {
  const textOf = (m: ChatMessage): string =>
    m.parts
      .map((p) => {
        if (p.type === "text") return p.text;
        if (p.type === "tool-call") return `[tool call ${p.toolId}] ${JSON.stringify(p.input)}`;
        if (p.type === "tool-result") return `[tool result] ${typeof p.output === "string" ? p.output : JSON.stringify(p.output)}`;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  const turns = messages.filter((m) => m.role !== "system");
  if (turns.length === 1 && turns[0]!.role === "user") return textOf(turns[0]!);
  return turns.map((m) => `### ${m.role}\n${textOf(m)}`).join("\n\n");
}

function finishReason(r: string): Extract<GenerateChunk, { type: "finish" }>["reason"] {
  if (r === "tool-calls" || r === "length" || r === "stop") return r;
  if (r === "error" || r === "content-filter" || r === "interrupted") return "error";
  return "stop";
}

function timeoutError(message: string): Error {
  const e = new Error(message);
  e.name = "TimeoutError";
  return e;
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(timeoutError(`${what} did not answer within ${ms} ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

const jsonLength = (v: unknown): number => {
  if (typeof v === "string") return v.length;
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return 0;
  }
};

/** OpenRouter's own figure for what the call cost (usage.cost), when it sent one. */
function reportedCost(p: ExecutableModelRef, u: LanguageModelUsage | undefined): number | undefined {
  if (p.provider !== "openrouter") return undefined;
  const cost = (u?.raw as { cost?: unknown } | undefined)?.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

function dbHealthStore(db: Db, now: Clock): HealthStore {
  db.migrate("providers", ["CREATE TABLE providers_health (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL)"]);
  return {
    load() {
      const row = db.get<{ json: string }>("SELECT json FROM providers_health WHERE id = 'health'");
      if (!row) return undefined;
      try {
        return JSON.parse(row.json) as HealthSnapshot;
      } catch {
        return undefined;
      }
    },
    save(snapshot) {
      db.run(
        "INSERT INTO providers_health (id, json, updated_at) VALUES ('health', ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
        [JSON.stringify(snapshot), now().toISOString()],
      );
    },
  };
}

export function createModelGateway(deps: ModelGatewayDeps): ProvidersModelGateway {
  const clock = deps.now ?? systemClock;
  const text = (key: string, vars: Record<string, string | number> = {}) => t(deps.locale?.() ?? "nl", key, vars);
  const kindText = (kind: string) => text(`kind.${kind}`);
  const nowMs = () => clock().getTime();
  const iso = (ms: number) => new Date(ms).toISOString();
  const health = new HealthBook(nowMs, deps.db ? dbHealthStore(deps.db, clock) : undefined);
  const localEmbedder =
    deps.localEmbedder ??
    createTransformersEmbedder({ ...(deps.modelsDir ? { cacheDir: deps.modelsDir } : {}), ...(deps.allowModelDownload ? { allowDownload: deps.allowModelDownload } : {}), now: clock });
  const warnedPrices = new Set<string>();
  const driverChecks = new Map<string, { at: number; value: Promise<DriverCheck> }>();
  const keySalt = randomBytes(16);
  const probeMs = deps.timeouts?.probeMs ?? DEFAULT_PROBE_MS;
  const driverMs = deps.timeouts?.driverMs ?? DEFAULT_DRIVER_MS;

  const providersNow = async (): Promise<ProviderSettingsMap> => (deps.getProviders ? await deps.getProviders() : {});
  const driversNow = (): readonly ExternalAgentDriver[] | undefined => (typeof deps.drivers === "function" ? deps.drivers() : deps.drivers);
  const imageDirsNow = (): readonly string[] => (typeof deps.imageDirs === "function" ? deps.imageDirs() : (deps.imageDirs ?? []));
  const driverOf = (id: string): ExternalAgentDriver | undefined => driversNow()?.find((d) => d.id === id);
  /** The routing policy plus the side roles a subscription-only setup borrows from its CLI (withCliSideRoles). */
  const routing = async () =>
    withCliSideRoles(await deps.getRouting(), (id) => {
      const d = driverOf(id);
      return d?.generate ? d.smallModel : undefined;
    });

  /** Salted per process: identifies "the same key" without keeping anything derived from it beyond this process. */
  const hashKey = (key: string | undefined): string => createHash("sha256").update(keySalt).update(key ?? "").digest("hex").slice(0, 24);

  async function readKey(providerId: string): Promise<string | undefined> {
    if (!deps.getSecret) return undefined;
    const k = (await deps.getSecret(providerLoginId(providerId)))?.[PROVIDER_KEY_FIELD];
    return k && k.trim() ? k.trim() : undefined;
  }

  function notify(level: "info" | "warn" | "error", message: string, req?: Pick<GenerateRequest, "agentId" | "runId" | "taskId">): void {
    if (!deps.events) return;
    try {
      deps.events.publish({
        type: "system",
        data: { level, message },
        ...(req?.agentId ? { agentId: req.agentId } : {}),
        ...(req?.runId ? { runId: req.runId } : {}),
        ...(req?.taskId ? { taskId: req.taskId } : {}),
      });
    } catch {
      // A notice must never break a model call.
    }
  }

  function book(req: GenerateRequest, usage: Usage, meta?: UsageMeta): void {
    if (!deps.budget || !req.agentId) return;
    try {
      deps.budget.record(req.agentId, usage, req.runId, meta);
    } catch (err) {
      notify("error", text("notice.bookingFailed", { agent: req.agentId, error: messageOf(err) }), req);
    }
  }

  function priceOf(p: ExecutableModelRef, req?: GenerateRequest): ModelPrice | undefined {
    const price = priceFor(p, deps.prices, clock());
    if (!price && !warnedPrices.has(p.ref)) {
      warnedPrices.add(p.ref);
      notify("warn", text("notice.noPrice", { model: p.ref }), req);
    }
    return price;
  }

  function checkDriver(id: string): Promise<DriverCheck> | undefined {
    const list = driversNow();
    if (!list) return undefined;
    const driver = list.find((d) => d.id === id);
    if (!driver) return Promise.resolve({ state: "not-installed", detail: `no driver for ${id}` });
    const t = nowMs();
    const hit = driverChecks.get(id);
    if (hit && t - hit.at < DRIVER_CHECK_TTL_MS) return hit.value;
    const value = withTimeout(driver.available(), driverMs, id).then(
      (r): DriverCheck => ({ state: !r.ok ? "not-installed" : r.loggedIn === false ? "logged-out" : "ok", ...(r.detail ? { detail: r.detail } : {}) }),
      (err: unknown): DriverCheck => ({ state: err instanceof Error && err.name === "TimeoutError" ? "unreachable" : "not-installed", detail: messageOf(err) }),
    );
    driverChecks.set(id, { at: t, value });
    return value;
  }

  async function driverFailure(ref: ModelRef, p: ParsedModelRef): Promise<CandidateFailure | undefined> {
    const check = await checkDriver(p.provider);
    if (!check || check.state === "ok") return undefined;
    return { model: ref, kind: check.state === "unreachable" ? "timeout" : check.state, message: check.detail ?? check.state };
  }

  async function availability(p: ExecutableModelRef, providers: ProviderSettingsMap): Promise<Availability> {
    if (providers[p.provider]?.enabled === false) return { ok: false, kind: "disabled", message: `${p.provider} is disabled` };
    let key: string | undefined;
    try {
      key = await readKey(p.provider);
    } catch (err) {
      return { ok: false, kind: "auth", message: `vault: ${messageOf(err)}` };
    }
    if (!key && p.needsKey) return { ok: false, kind: "no-key", message: `no API key for ${p.provider}` };
    const keyHash = hashKey(key);
    const bench = health.benched(p.ref, p.provider, keyHash);
    if (bench) return { ok: false, kind: "benched", message: `benched after ${bench.kind}`, retryAt: iso(bench.until) };
    return { ok: true, auth: key ? { apiKey: key } : {}, keyHash };
  }

  const failureOf = (ref: ModelRef, a: Exclude<Availability, { ok: true }>): CandidateFailure => ({ model: ref, kind: a.kind, message: a.message, ...(a.retryAt ? { retryAt: a.retryAt } : {}) });

  function pausedFor(plan: Plan, failures: CandidateFailure[]): PausedForModel {
    const first = failures.find((f) => f.model === plan.primary) ?? failures.find((f) => f.kind !== "not-configured") ?? failures[0];
    return new PausedForModel({
      model: plan.primary,
      ...(plan.role ? { role: plan.role } : {}),
      reason: first?.kind ?? "unknown",
      ...(first?.retryAt ? { retryAt: first.retryAt } : {}),
      skipped: failures.map((f) => f.model),
    });
  }

  function usageOf(u: LanguageModelUsage | undefined, p: ExecutableModelRef, req: GenerateRequest): Usage {
    const tokens = {
      inputTokens: u?.inputTokens ?? 0,
      outputTokens: u?.outputTokens ?? 0,
      cachedInputTokens: u?.inputTokenDetails?.cacheReadTokens ?? 0,
      cacheWriteTokens: u?.inputTokenDetails?.cacheWriteTokens ?? 0,
    };
    const reported = reportedCost(p, u);
    if (reported !== undefined) return { ...priced(undefined, tokens), costUsd: reported };
    return priced(priceOf(p, req), tokens);
  }

  async function* callModel(model: LanguageModel, p: ExecutableModelRef, prompt: PreparedPrompt, req: GenerateRequest, keyHash: string, isLast: boolean, inputEstimate: number, attempt: Attempt): AsyncGenerator<GenerateChunk> {
    const stop = new AbortController();
    const signal = req.signal ? AbortSignal.any([req.signal, stop.signal]) : stop.signal;
    let finished = false;
    let generating = false;
    let outputChars = 0;
    const streamedInputs = new Set<string>();
    try {
      const result = streamText({
        model,
        ...(prompt.instructions ? { instructions: prompt.instructions } : {}),
        messages: prompt.messages,
        ...(prompt.tools ? { tools: prompt.tools } : {}),
        ...(req.responseSchema ? { output: Output.object({ schema: jsonSchema(req.responseSchema) }) } : {}),
        ...(req.maxOutputTokens !== undefined ? { maxOutputTokens: req.maxOutputTokens } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        // Automatic prompt caching: the stable prefix (tools, system, earlier turns) is read back at a tenth of the price.
        ...(p.flavor === "anthropic" ? { providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } } : {}),
        abortSignal: signal,
        maxRetries: isLast ? (deps.maxRetries ?? 2) : 0,
        timeout: { firstChunkMs: deps.timeouts?.firstChunkMs ?? DEFAULT_FIRST_CHUNK_MS, chunkMs: deps.timeouts?.chunkMs ?? DEFAULT_CHUNK_MS },
        onError: () => {},
      });
      let finish: { reason: string; usage: LanguageModelUsage } | undefined;
      for await (const part of result.fullStream) {
        switch (part.type) {
          case "text-start":
          case "reasoning-start":
          case "tool-input-start":
            generating = true;
            break;
          case "tool-input-delta":
            generating = true;
            streamedInputs.add(part.id);
            outputChars += part.delta.length;
            break;
          case "text-delta":
            generating = true;
            if (part.text) {
              outputChars += part.text.length;
              yield { type: "text", delta: part.text };
            }
            break;
          case "reasoning-delta":
            generating = true;
            if (part.text) {
              outputChars += part.text.length;
              yield { type: "reasoning", delta: part.text };
            }
            break;
          case "tool-call": {
            const input = part.input;
            const valid = part.invalid !== true && typeof input === "object" && input !== null && !Array.isArray(input);
            generating = true;
            if (!streamedInputs.has(part.toolCallId)) outputChars += jsonLength(input);
            yield {
              type: "tool-call",
              callId: part.toolCallId,
              toolId: prompt.toolIds.get(part.toolName) ?? part.toolName,
              input: valid ? (input as Record<string, unknown>) : {},
              ...(valid ? {} : { invalid: true }),
            };
            break;
          }
          case "error":
            throw part.error instanceof Error ? part.error : new Error(messageOf(part.error), { cause: part.error });
          case "abort":
            throw req.signal?.aborted ? req.signal.reason : timeoutError("model call timed out");
          case "finish":
            finish = { reason: part.finishReason, usage: part.totalUsage };
            break;
        }
      }
      if (!finish) throw new Error(`${p.ref} ended its stream without a finish`);
      const headers = await result.response.then((r) => r.headers, () => undefined);
      health.recordSuccess(p.ref, p.provider, keyHash, headers);
      const usage = usageOf(finish.usage, p, req);
      finished = true;
      book(req, usage);
      yield { type: "finish", reason: finishReason(finish.reason), usage, model: p.ref };
    } finally {
      if (!finished) {
        stop.abort();
        // Once the model has started generating, the provider has processed (and bills) the whole prompt.
        if (generating || outputChars > 0) {
          attempt.partial = priced(priceOf(p, req), { inputTokens: inputEstimate, outputTokens: tokensForChars(outputChars) });
          book(req, attempt.partial);
        }
      }
    }
  }

  async function* stream(req: GenerateRequest): AsyncGenerator<GenerateChunk> {
    const plan = planFor(req, await routing());
    const providers = await providersNow();
    const primary = parseModelRef(plan.primary, providers);
    const prompt = await preparePrompt(req, { imageDirs: imageDirsNow() });
    const inputEstimate = estimateInputTokens(req);
    if (deps.budget && req.agentId) {
      const price = primary.kind === "api" || primary.kind === "local" ? priceFor(primary, deps.prices, clock()) : undefined;
      const estimateUsd = price ? costUsd(price, { inputTokens: inputEstimate, outputTokens: 0 }) : 0;
      if (!deps.budget.allow(req.agentId, estimateUsd)) throw new BudgetExceededError(req.agentId, estimateUsd, { model: plan.primary, ...(plan.role ? { role: plan.role } : {}) });
    }
    const failures: CandidateFailure[] = [...plan.unresolved];

    for (let i = 0; i < plan.candidates.length; i++) {
      const ref = plan.candidates[i]!;
      const p = i === 0 ? primary : parseModelRef(ref, providers);
      if (i > 0 && plan.pause && isWeaker(primary, p)) {
        const paused = pausedFor(plan, failures);
        notify("warn", text("notice.pausedInsteadOfWeaker", { model: plan.primary, kind: kindText(paused.reason), fallback: ref }), req);
        throw paused;
      }
      if (p.kind === "driver") {
        const down = await driverFailure(ref, p);
        if (down) {
          failures.push(down);
          continue;
        }
        const driver = driverOf(p.provider);
        if (!driver?.generate || req.tools?.length) throw new RequiresDriverError(ref, plan.role);
        const res = await driver.generate({
          ...(req.system ? { system: req.system } : {}),
          prompt: driverPrompt(req.messages),
          ...(p.model ? { model: p.model } : {}),
          ...(req.responseSchema ? { responseSchema: req.responseSchema } : {}),
          ...(req.signal ? { signal: req.signal } : {}),
        });
        if (res.finish === "stopped") throw req.signal?.aborted ? req.signal.reason : new Error(`${ref} was stopped`);
        // A one-shot side call is not an agent turn: Budget.turnsPerDay counts the turns the engine books.
        const cli: UsageMeta = { billing: driver.billing ?? "subscription" };
        if (res.finish === "stop") {
          book(req, res.usage, cli);
          const text = res.json !== undefined ? JSON.stringify(res.json) : res.text;
          if (text) yield { type: "text", delta: text };
          yield { type: "finish", reason: "stop", usage: res.usage, model: ref };
          return;
        }
        book(req, res.usage, cli);
        failures.push({ model: ref, kind: res.finish === "limit" ? "rate-limit" : "server", message: res.error ?? `${driver.label} failed` });
        const next = plan.candidates[i + 1];
        const why = res.finish === "limit" ? text("notice.usageLimit") : (res.error ?? text("notice.error"));
        notify("warn", next ? text("notice.cliFailed", { model: ref, why, next }) : text("notice.cliFailedLast", { model: ref, why }), req);
        continue;
      }
      if (p.kind === "embedder") throw new InvalidModelRefError(ref, "an embedding model cannot generate text");
      const avail = await availability(p, providers);
      if (!avail.ok) {
        failures.push(failureOf(ref, avail));
        continue;
      }
      const model = deps.languageModel?.(p, avail.auth) ?? defaultLanguageModel(p, avail.auth);
      const attempt: Attempt = {};
      let emitted = false;
      try {
        for await (const chunk of callModel(model, p, prompt, req, avail.keyHash, i === plan.candidates.length - 1, inputEstimate, attempt)) {
          emitted = true;
          yield chunk;
        }
        return;
      } catch (err) {
        const c = classifyError(err, req.signal);
        if (c.kind === "aborted") throw err;
        if (emitted) {
          if (FALLBACK_KINDS.has(c.kind)) health.recordFailure(ref, p.provider, c, avail.keyHash);
          throw new ModelStreamError(ref, c.kind, err, { ...(plan.role ? { role: plan.role } : {}), ...(attempt.partial ? { usage: attempt.partial } : {}) });
        }
        if (c.kind === "bad-request") throw new InvalidRequestError(`${ref} rejected the request: ${c.message}`, { model: ref, ...(plan.role ? { role: plan.role } : {}), cause: err });
        if (!FALLBACK_KINDS.has(c.kind)) throw new ModelUnavailableError(plan.role, [...failures, { model: ref, kind: c.kind, message: c.message }], { model: plan.primary, cause: err });
        const until = health.recordFailure(ref, p.provider, c, avail.keyHash);
        failures.push({ model: ref, kind: c.kind, message: c.message, ...(until ? { retryAt: iso(until) } : {}) });
        const next = plan.candidates[i + 1];
        const why =
          c.kind === "auth"
            ? text("notice.keyRefused", { provider: p.provider })
            : until
              ? text("notice.failedBenched", { model: ref, kind: kindText(c.kind), until: iso(until) })
              : text("notice.failed", { model: ref, kind: kindText(c.kind) });
        notify("warn", next ? text("notice.trying", { why, next }) : text("notice.noneLeft", { why }), req);
      }
    }
    if (plan.pause && failures.length > 0) throw pausedFor(plan, failures);
    throw new ModelUnavailableError(plan.role, failures, { model: plan.primary });
  }

  async function generate(req: GenerateRequest): Promise<{ text: string; json?: unknown; usage: Usage; model: ModelRef }> {
    const check = req.responseSchema ? compileResponseSchema(req.responseSchema) : undefined;
    let text = "";
    let finish: Extract<GenerateChunk, { type: "finish" }> | undefined;
    for await (const chunk of stream(req)) {
      if (chunk.type === "text") text += chunk.delta;
      else if (chunk.type === "finish") finish = chunk;
    }
    if (!finish) throw new ModelUnavailableError(req.role, []);
    if (!check) return { text, usage: finish.usage, model: finish.model };
    const where = { model: finish.model, ...(req.role ? { role: req.role } : {}) };
    let json: unknown;
    try {
      json = parseJsonText(text);
    } catch (err) {
      throw new StructuredOutputError(text, { ...where, cause: err });
    }
    const issues = check(json);
    if (issues.length > 0) throw new StructuredOutputError(text, { ...where, issues });
    return { text, json, usage: finish.usage, model: finish.model };
  }

  async function embed(texts: string[], opts: { kind?: EmbedKind; signal?: AbortSignal } = {}): Promise<Embeddings> {
    const plan = embeddingPlan(await deps.getRouting());
    if (texts.length === 0) return { vectors: [], model: plan.primary };
    const kind = opts.kind ?? "query";
    const providers = await providersNow();
    const primary = parseModelRef(plan.primary, providers);
    const failures: CandidateFailure[] = [...plan.unresolved];
    for (let i = 0; i < plan.candidates.length; i++) {
      const ref = plan.candidates[i]!;
      const p = i === 0 ? primary : parseModelRef(ref, providers);
      if (i > 0 && plan.pause && isWeaker(primary, p)) throw pausedFor(plan, failures);
      if (p.kind === "driver") throw new InvalidModelRefError(ref, "an agent CLI cannot embed text");
      opts.signal?.throwIfAborted();
      let keyHash = "";
      try {
        if (p.kind === "embedder") {
          const vectors = await localEmbedder.embed(p.modelId, texts, kind, opts.signal);
          return { vectors, model: ref };
        }
        const avail = await availability(p, providers);
        if (!avail.ok) {
          failures.push(failureOf(ref, avail));
          continue;
        }
        keyHash = avail.keyHash;
        const model = deps.embeddingModel?.(p, avail.auth) ?? defaultEmbeddingModel(p, avail.auth);
        const prefix = prefixFor(p.modelId, kind);
        const r = await embedMany({
          model,
          values: prefix ? texts.map((t) => prefix + t) : texts,
          maxRetries: i === plan.candidates.length - 1 ? (deps.maxRetries ?? 2) : 0,
          ...(opts.signal ? { abortSignal: opts.signal } : {}),
        });
        health.recordSuccess(ref, p.provider, keyHash);
        return { vectors: r.embeddings, model: ref };
      } catch (err) {
        if (opts.signal?.aborted) throw err;
        const c = classifyError(err);
        if (p.kind !== "embedder") {
          if (c.kind === "bad-request") throw new InvalidRequestError(`${ref} rejected the embedding request: ${c.message}`, { model: ref, role: "embedding", cause: err });
          if (!FALLBACK_KINDS.has(c.kind)) throw new ModelUnavailableError("embedding", [...failures, { model: ref, kind: c.kind, message: c.message }], { model: plan.primary, cause: err });
          health.recordFailure(ref, p.provider, c, keyHash);
        }
        failures.push({ model: ref, kind: c.kind, message: c.message });
        const next = plan.candidates[i + 1];
        if (next) notify("warn", text("notice.embeddingFallback", { model: ref, kind: kindText(c.kind), next }));
      }
    }
    if (plan.pause && failures.length > 0) throw pausedFor(plan, failures);
    throw new ModelUnavailableError("embedding", failures, { model: plan.primary });
  }

  async function resolve(role: ModelRole): Promise<ModelRef> {
    const plan = planForRole(role, await routing());
    const providers = await providersNow();
    const primary = parseModelRef(plan.primary, providers);
    const failures: CandidateFailure[] = [...plan.unresolved];
    for (let i = 0; i < plan.candidates.length; i++) {
      const ref = plan.candidates[i]!;
      const p = i === 0 ? primary : parseModelRef(ref, providers);
      if (i > 0 && plan.pause && isWeaker(primary, p)) throw pausedFor(plan, failures);
      if (p.kind === "driver") {
        const down = await driverFailure(ref, p);
        if (!down) return ref;
        failures.push(down);
        continue;
      }
      if (p.kind === "embedder") return ref;
      const avail = await availability(p, providers);
      if (avail.ok) return ref;
      failures.push(failureOf(ref, avail));
    }
    if (plan.pause && failures.length > 0) throw pausedFor(plan, failures);
    throw new ModelUnavailableError(role, failures, { model: plan.primary });
  }

  /** A free request that says whether the endpoint answers and accepts the key; the verdict is remembered per key. */
  async function probe(p: ExecutableModelRef, key: string | undefined, keyHash: string): Promise<"ok" | "auth-failed" | "unreachable"> {
    const { url, headers } = keyCheckRequest(p, key);
    try {
      const res = await (deps.fetch ?? fetch)(url, { headers, signal: AbortSignal.timeout(probeMs) });
      await res.body?.cancel().catch(() => {});
      if (res.status === 401 || res.status === 403) {
        health.recordKeyCheck(p.provider, keyHash, false);
        return "auth-failed";
      }
      if (res.ok || res.status === 429) {
        health.recordKeyCheck(p.provider, keyHash, true);
        return "ok";
      }
      return "unreachable";
    } catch {
      return "unreachable";
    }
  }

  async function providerRow(p: ExecutableModelRef, providers: ProviderSettingsMap): Promise<ProviderStatus> {
    const base = { id: p.provider, kind: p.kind, label: providerLabel(p.provider, providers[p.provider]), usageWindows: health.usageWindows(p.provider) };
    const row = (state: ProviderState, extra: { detail?: string; benchedUntil?: string } = {}): ProviderStatus => ({ ...base, available: state === "ok", state, ...extra });
    if (providers[p.provider]?.enabled === false) return row("disabled");
    let key: string | undefined;
    try {
      key = await readKey(p.provider);
    } catch (err) {
      return row("auth-failed", { detail: `vault: ${messageOf(err)}` });
    }
    if (p.needsKey && !key) return row("no-key");
    const keyHash = hashKey(key);
    const t = nowMs();
    const verdict = health.keyVerdict(p.provider, keyHash);
    if (verdict && !verdict.ok && t - verdict.at < AUTH_RETRY_MS) return row("auth-failed", { benchedUntil: iso(verdict.at + AUTH_RETRY_MS) });
    const bench = health.providerBench(p.provider);
    if (bench) return row("benched", { benchedUntil: iso(bench.until), detail: bench.model ? `${bench.model}: ${bench.kind}` : bench.kind });
    if (p.kind === "api" && verdict?.ok && t - verdict.at < KEY_OK_TTL_MS) return row("ok");
    const probed = await probe(p, key, keyHash);
    return probed === "auth-failed" ? row("auth-failed", { benchedUntil: iso(nowMs() + AUTH_RETRY_MS) }) : row(probed);
  }

  async function driverRow(d: ExternalAgentDriver): Promise<ProviderStatus> {
    const check = (await checkDriver(d.id)) ?? { state: "ok" };
    let usageWindows: ProviderStatus["usageWindows"] = [];
    if (d.usageWindows) {
      try {
        usageWindows = await withTimeout(d.usageWindows(), driverMs, `${d.id} usage windows`);
      } catch {
        usageWindows = [];
      }
    }
    return { id: d.id, kind: d.id.startsWith("acp:") ? "acp" : "cli", label: d.label, available: check.state === "ok", state: check.state, ...(check.detail ? { detail: check.detail } : {}), usageWindows };
  }

  function embedderRow(models: string[]): ProviderStatus {
    const states = models.map((m) => [m, localEmbedder.state(m)] as const);
    const failed = states.find(([, s]) => s.startsWith("load-failed"));
    const base = { id: "transformers", kind: "local" as const, label: providerLabel("transformers"), usageWindows: [] };
    if (failed) return { ...base, available: false, state: "unreachable", detail: `${failed[0]}: ${failed[1]}` };
    const absent = models.map((m) => [m, localEmbedder.info?.(m)] as const).find(([, i]) => i?.state === "missing" || i?.state === "downloading");
    if (absent) {
      const [m, i] = absent;
      const detail =
        i!.state === "downloading"
          ? `${m}: downloading from ${MODEL_HUB_HOST}${i!.progress !== undefined ? ` (${Math.round(i!.progress * 100)}%)` : ""}`
          : i!.downloadAllowed
            ? `${m}: not downloaded yet (downloaded once from ${MODEL_HUB_HOST})`
            : `${m}: not downloaded; downloading is off in Settings`;
      return { ...base, available: false, state: "not-installed", detail };
    }
    return { ...base, available: true, state: "ok", detail: states.map(([m, s]) => `${m}: ${s}`).join(", ") };
  }

  /** The local model the embedding role uses (its first transformers candidate), else the default one, not in use. */
  async function localModel(): Promise<{ ref: ModelRef; modelId: string; inUse: boolean }> {
    const providers = await providersNow();
    let candidates: string[] = [];
    try {
      candidates = embeddingPlan(await deps.getRouting()).candidates;
    } catch {
      // An embedding route that cannot be resolved uses no local model.
    }
    for (const ref of candidates) {
      try {
        const p = parseModelRef(ref, providers);
        if (p.kind === "embedder") return { ref, modelId: p.modelId, inUse: true };
      } catch {
        // Unparseable candidates are reported by status().
      }
    }
    return { ref: DEFAULT_EMBEDDING_MODEL, modelId: DEFAULT_EMBEDDING_MODEL.slice("transformers:".length), inUse: false };
  }

  const localEmbedding: LocalEmbeddingControl = {
    async status() {
      const m = await localModel();
      // An injected embedder without a download step (tests, a custom backend) has its model at hand.
      const info = localEmbedder.info?.(m.modelId) ?? { state: "present" as const, downloadAllowed: false };
      return {
        model: m.ref,
        inUse: m.inUse,
        allowDownload: info.downloadAllowed,
        state: info.state,
        ...(info.progress !== undefined ? { progress: info.progress } : {}),
        ...(info.error !== undefined ? { error: info.error } : {}),
        source: MODEL_HUB_HOST,
        ...(m.ref === DEFAULT_EMBEDDING_MODEL ? { sizeMb: DEFAULT_EMBEDDING_MODEL_MB } : {}),
      };
    },
    async download() {
      const m = await localModel();
      if (!localEmbedder.info?.(m.modelId).downloadAllowed) throw new ServiceError("download-off", 409, "downloading the local embedding model is off in Settings");
      void localEmbedder.prepare?.(m.modelId, { force: true });
      return localEmbedding.status();
    },
    async apply() {
      const m = await localModel();
      const info = localEmbedder.info?.(m.modelId);
      if (!info) return;
      if (!info.downloadAllowed) localEmbedder.cancelDownloads?.();
      else if (m.inUse && (info.state === "missing" || info.state === "failed")) void localEmbedder.prepare?.(m.modelId, { force: true });
    },
  };

  async function status(): Promise<ProviderStatus[]> {
    const providers = await providersNow();
    const policy = await routing();
    const executable = new Map<string, ExecutableModelRef>();
    const broken = new Map<string, string>();
    const embedders = new Set<string>();
    const driverRefs = new Set<string>();
    const consider = (ref: ModelRef) => {
      if (ref.startsWith("role:")) return;
      let p: ParsedModelRef;
      try {
        p = parseModelRef(ref, providers);
      } catch (err) {
        const id = ref.slice(0, ref.indexOf(":"));
        if (providers[id]) broken.set(id, messageOf(err));
        return;
      }
      if (p.kind === "driver") driverRefs.add(p.provider);
      else if (p.kind === "embedder") embedders.add(p.modelId);
      else if (!executable.has(p.provider)) executable.set(p.provider, p);
    };
    for (const [id, s] of Object.entries(providers)) {
      if (BUILTIN_PROVIDERS[id] || s.compatible === "openai") consider(`${id}:status`);
    }
    for (const choice of Object.values(policy.roles ?? {})) {
      if (!choice) continue;
      for (const ref of [choice.primary, ...(choice.fallback ?? [])]) consider(ref);
    }
    if (!policy.roles?.embedding) consider(DEFAULT_EMBEDDING_MODEL);

    const safe = (fallback: Omit<ProviderStatus, "available" | "state" | "detail">, row: () => Promise<ProviderStatus>): Promise<ProviderStatus> =>
      row().catch((err: unknown) => ({ ...fallback, available: false, state: "unreachable" as const, detail: messageOf(err) }));

    const rows: Promise<ProviderStatus>[] = [];
    for (const p of executable.values()) {
      rows.push(safe({ id: p.provider, kind: p.kind, label: providerLabel(p.provider, providers[p.provider]), usageWindows: [] }, () => providerRow(p, providers)));
    }
    for (const [id, why] of broken) {
      rows.push(Promise.resolve({ id, kind: "api", label: providerLabel(id, providers[id]), available: false, state: "unreachable", detail: why, usageWindows: [] }));
    }
    if (embedders.size > 0) rows.push(Promise.resolve(embedderRow([...embedders])));
    const wired = driversNow();
    if (wired) {
      for (const d of wired) {
        rows.push(safe({ id: d.id, kind: d.id.startsWith("acp:") ? "acp" : "cli", label: d.label, usageWindows: [] }, () => driverRow(d)));
      }
      for (const ref of driverRefs) {
        if (wired.some((d) => d.id === ref)) continue;
        rows.push(Promise.resolve({ id: ref, kind: ref.startsWith("acp:") ? "acp" : "cli", label: ref, available: false, state: "not-installed", detail: `no driver for ${ref}`, usageWindows: [] }));
      }
    }
    return Promise.all(rows);
  }

  return { stream, generate, embed, resolve, status, localEmbedding };
}
