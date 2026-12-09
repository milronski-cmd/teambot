import { z } from "zod";

/**
 * A model reference. Forms:
 *  - "anthropic:claude-sonnet-5-5", "openai:gpt-…", "google:…", "xai:…", "openrouter:vendor/model"  (API via AI SDK)
 *  - "ollama:qwen3.8-27b", "openai-compatible:http://127.0.0.1:18434/v1#model"                         (local)
 *  - "<custom-id>:<model>" for an OpenAI-compatible endpoint declared in Settings.providers (compatible "openai")
 *  - "cli:claude-code", "cli:codex", "acp:<command>"                                                  (subscription CLIs)
 *  - "cli:<name>/<model>": that CLI with one of its models or aliases, e.g. "cli:claude-code/haiku" (cli refs only:
 *    an acp command may itself contain "/")
 *  - "role:<ModelRole>": let routing pick the model for that role. The gateway resolves it inside any ModelChoice;
 *    the engine calls ModelGateway.resolve first to learn whether the agent runs natively or through a driver.
 */
export const ModelRef = z.string().regex(/^[a-z0-9-]+:.+$/);
export type ModelRef = z.infer<typeof ModelRef>;

/** Splits a driver ref into the driver id (ExternalAgentDriver.id) and the CLI model, if the ref names one. */
export function driverRefParts(ref: string): { driver: string; model?: string } {
  const slash = ref.startsWith("cli:") ? ref.indexOf("/") : -1;
  if (slash < 0) return { driver: ref };
  const model = ref.slice(slash + 1);
  return model ? { driver: ref.slice(0, slash), model } : { driver: ref.slice(0, slash) };
}

/** Which job a model call does; routing picks a model per role. */
export const ModelRole = z.enum(["plan", "act", "critic", "cheap", "local", "embedding", "vision"]);
export type ModelRole = z.infer<typeof ModelRole>;

export const ModelChoice = z.object({
  primary: ModelRef,
  /** Tried in order on rate limit / outage. */
  fallback: z.array(ModelRef).default([]),
  /** Important work pauses instead of falling back to a weaker model. */
  pauseInsteadOfWeakerFallback: z.boolean().default(false),
});
export type ModelChoice = z.infer<typeof ModelChoice>;

export const RoutingPolicy = z.object({
  roles: z.partialRecord(ModelRole, ModelChoice),
});
export type RoutingPolicy = z.infer<typeof RoutingPolicy>;

/** For asymmetric embedding models (E5 and similar): search queries and stored passages get different prefixes. */
export const EmbedKind = z.enum(["query", "passage"]);
export type EmbedKind = z.infer<typeof EmbedKind>;

/**
 * The local embedding model (skill routing, memory recall) on this PC. Its files come once from the Hugging Face hub,
 * and only while Settings.embeddings.allowModelDownload is on; without them search uses keywords.
 * present = in <home>/models; missing = not there and not downloading; failed = the last download or load failed.
 */
export const LocalEmbeddingState = z.enum(["present", "missing", "downloading", "failed"]);
export type LocalEmbeddingState = z.infer<typeof LocalEmbeddingState>;

/** GET /embeddings/model. */
export const LocalEmbeddingStatus = z.object({
  /** "transformers:<model>" the embedding role uses; the default local model when the role is routed elsewhere. */
  model: ModelRef,
  /** False when the embedding role uses another model (an API or a local server); the download setting then does nothing. */
  inUse: z.boolean(),
  /** Settings.embeddings.allowModelDownload as the engine reads it now. */
  allowDownload: z.boolean(),
  state: LocalEmbeddingState,
  /** 0..1 while downloading, once the size is known. */
  progress: z.number().min(0).max(1).optional(),
  /** Why the last download or load failed (state "failed"). */
  error: z.string().optional(),
  /** Host the model files are downloaded from. Nothing but the request for the files is sent there. */
  source: z.string(),
  /** Approximate download size; known for the default model only. */
  sizeMb: z.number().optional(),
});
export type LocalEmbeddingStatus = z.infer<typeof LocalEmbeddingStatus>;

/**
 * Codes of the errors ModelGateway throws. Callers branch on `code` (see modelErrorCode) without importing the
 * providers package. "paused-for-model" carries retryAt and means: pause the work, resume at retryAt (the
 * pauseInsteadOfWeakerFallback rule). "budget-exceeded" means BudgetService.allow refused the call.
 */
export const ModelErrorCode = z.enum([
  "paused-for-model",
  "model-unavailable",
  "no-model-for-role",
  "requires-driver",
  "budget-exceeded",
  "model-stream-error",
  "structured-output",
  "invalid-model-ref",
  "invalid-request",
]);
export type ModelErrorCode = z.infer<typeof ModelErrorCode>;

/** Shape every ModelGateway error has (on top of Error). */
export interface ModelErrorInfo {
  code: ModelErrorCode;
  message: string;
  model?: ModelRef;
  role?: ModelRole;
  /** When the model (or any model of the chain) is expected to be usable again. */
  retryAt?: string;
}

export function modelErrorCode(err: unknown): ModelErrorCode | undefined {
  if (typeof err !== "object" || err === null) return undefined;
  const parsed = ModelErrorCode.safeParse((err as { code?: unknown }).code);
  return parsed.success ? parsed.data : undefined;
}

/** Machine-readable provider state; the dashboard translates it (detail stays free text). */
export const ProviderState = z.enum(["ok", "no-key", "disabled", "auth-failed", "unreachable", "benched", "not-installed", "logged-out"]);
export type ProviderState = z.infer<typeof ProviderState>;

/** One row of GET /providers: API and local providers from the ModelGateway, CLI/ACP agents from the drivers. */
export const ProviderStatus = z.object({
  id: z.string(),
  kind: z.enum(["api", "cli", "acp", "local"]),
  label: z.string(),
  available: z.boolean(),
  state: ProviderState.default("ok"),
  detail: z.string().optional(),
  /** Set in state "benched" (rate limit, outage or auth failure). */
  benchedUntil: z.string().optional(),
  /** Subscription windows / rate limits, 0..1 used. */
  usageWindows: z.array(z.object({ name: z.string(), usedFraction: z.number(), resetsAt: z.string().optional() })).default([]),
});
export type ProviderStatus = z.infer<typeof ProviderStatus>;

/**
 * Settings.providers[id]. A built-in id (anthropic, openai, ollama, …) only takes enabled/baseUrl. Any other id with
 * compatible "openai" declares the user's own OpenAI-compatible endpoint (DeepSeek, Groq, a LAN llama.cpp box);
 * its models are referenced as "<id>:<model>". hasKey is derived by the server from the vault and ignored on save.
 */
export const ProviderSettings = z.object({
  enabled: z.boolean(),
  baseUrl: z.string().optional(),
  label: z.string().optional(),
  compatible: z.literal("openai").optional(),
  /** Custom endpoints only: false for keyless local servers. Default true for remote URLs, false for loopback/LAN. */
  needsKey: z.boolean().optional(),
  hasKey: z.boolean().default(false),
});
export type ProviderSettings = z.infer<typeof ProviderSettings>;

/**
 * Provider API keys live in the vault: login id providerLoginId(<providerId>), service "provider:<providerId>",
 * kind "api-key", secret { apiKey }. Written by PUT /providers/:id/key, read only by the ModelGateway.
 */
export const providerLoginId = (providerId: string): string => `provider-${providerId}`;
export const PROVIDER_KEY_FIELD = "apiKey";
