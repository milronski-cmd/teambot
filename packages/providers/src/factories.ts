import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createXai } from "@ai-sdk/xai";
import type { EmbeddingModel, LanguageModel } from "ai";
import type { ExecutableModelRef } from "./model-ref.ts";

export interface ProviderAuth {
  /** Never logged; passed straight to the provider client. */
  apiKey?: string;
}

/**
 * Security invariant: the SDK clients read ANTHROPIC_BASE_URL / OPENAI_BASE_URL from the environment when no
 * baseURL is passed, which would send the vault key to whatever endpoint the environment names. The base URL
 * is therefore always passed explicitly.
 */
const DEFAULT_BASE_URLS: Readonly<Record<Exclude<ExecutableModelRef["flavor"], "openai-compatible">, string>> = {
  anthropic: "https://api.anthropic.com/v1",
  openai: "https://api.openai.com/v1",
  google: "https://generativelanguage.googleapis.com/v1beta",
  xai: "https://api.x.ai/v1",
};

/**
 * Builds AI SDK models for a parsed ref. An apiKey is always passed explicitly for API providers, so the
 * SDK never picks up a key from environment variables the user did not configure in TeamBot.
 */
export function defaultLanguageModel(p: ExecutableModelRef, auth: ProviderAuth): LanguageModel {
  const apiKey = auth.apiKey ?? "";
  switch (p.flavor) {
    case "anthropic":
      return createAnthropic({ apiKey, baseURL: p.baseUrl ?? DEFAULT_BASE_URLS.anthropic })(p.modelId);
    case "openai":
      return createOpenAI({ apiKey, baseURL: p.baseUrl ?? DEFAULT_BASE_URLS.openai })(p.modelId);
    case "google":
      return createGoogleGenerativeAI({ apiKey, baseURL: p.baseUrl ?? DEFAULT_BASE_URLS.google })(p.modelId);
    case "xai":
      return createXai({ apiKey, baseURL: p.baseUrl ?? DEFAULT_BASE_URLS.xai })(p.modelId);
    case "openai-compatible":
      return compatible(p, auth).chatModel(p.modelId);
  }
}

export function defaultEmbeddingModel(p: ExecutableModelRef, auth: ProviderAuth): EmbeddingModel {
  const apiKey = auth.apiKey ?? "";
  switch (p.flavor) {
    case "openai":
      return createOpenAI({ apiKey, baseURL: p.baseUrl ?? DEFAULT_BASE_URLS.openai }).embeddingModel(p.modelId);
    case "google":
      return createGoogleGenerativeAI({ apiKey, baseURL: p.baseUrl ?? DEFAULT_BASE_URLS.google }).embeddingModel(p.modelId);
    case "openai-compatible":
      return compatible(p, auth).embeddingModel(p.modelId);
    default:
      throw new Error(`${p.provider} has no embedding models`);
  }
}

function compatible(p: ExecutableModelRef, auth: ProviderAuth) {
  if (!p.baseUrl) throw new Error(`${p.provider} needs a base URL`);
  return createOpenAICompatible({
    name: p.provider,
    baseURL: p.baseUrl,
    ...(auth.apiKey ? { apiKey: auth.apiKey } : {}),
    includeUsage: true,
    supportsStructuredOutputs: true,
    // OpenRouter reports what it billed (usage.cost) only when asked; that figure replaces our price estimate.
    ...(p.provider === "openrouter" ? { transformRequestBody: (args: Record<string, unknown>) => ({ ...args, usage: { include: true } }) } : {}),
  });
}

/**
 * A free, read-only request that tells whether a key is accepted (2xx) or rejected (401/403), for status().
 * OpenRouter's model list is public, so its key endpoint is used instead.
 */
export function keyCheckRequest(p: ExecutableModelRef, apiKey: string | undefined): { url: string; headers: Record<string, string> } {
  const base = p.flavor === "openai-compatible" ? p.baseUrl ?? "" : p.baseUrl ?? DEFAULT_BASE_URLS[p.flavor];
  switch (p.flavor) {
    case "anthropic":
      return { url: `${base}/models?limit=1`, headers: { "anthropic-version": "2023-06-01", ...(apiKey ? { "x-api-key": apiKey } : {}) } };
    case "google":
      return { url: `${base}/models?pageSize=1`, headers: apiKey ? { "x-goog-api-key": apiKey } : {} };
    default:
      return { url: p.provider === "openrouter" ? `${base}/key` : `${base}/models`, headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} };
  }
}
