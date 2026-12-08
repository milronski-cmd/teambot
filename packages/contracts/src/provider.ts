import { z } from "zod";

/**
 * A model reference. Forms:
 *  - "anthropic:claude-sonnet-5-5", "openai:gpt-…", "google:…", "xai:…", "openrouter:vendor/model"  (API via AI SDK)
 *  - "ollama:qwen3.8-27b", "openai-compatible:http://127.0.0.1:18434/v1#model"                         (local)
 *  - "cli:claude-code", "cli:codex", "acp:<command>"                                                  (subscription CLIs)
 */
export const ModelRef = z.string().regex(/^[a-z0-9-]+:.+$/);
export type ModelRef = z.infer<typeof ModelRef>;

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

export const ProviderStatus = z.object({
  id: z.string(),
  kind: z.enum(["api", "cli", "acp", "local"]),
  label: z.string(),
  available: z.boolean(),
  detail: z.string().optional(),
  /** Subscription windows / rate limits, 0..1 used. */
  usageWindows: z.array(z.object({ name: z.string(), usedFraction: z.number(), resetsAt: z.string().optional() })).default([]),
});
export type ProviderStatus = z.infer<typeof ProviderStatus>;
