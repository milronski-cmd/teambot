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
 * Builds AI SDK models for a parsed ref. An apiKey is always passed explicitly for API providers, so the
 * SDK never picks up a key from environment variables the user did not configure in TeamBot.
 */
export function defaultLanguageModel(p: ExecutableModelRef, auth: ProviderAuth): LanguageModel {
  const baseURL = p.baseUrl;
  const apiKey = auth.apiKey ?? "";
  switch (p.flavor) {
    case "anthropic":
      return createAnthropic({ apiKey, ...(baseURL ? { baseURL } : {}) })(p.modelId);
    case "openai":
      return createOpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) })(p.modelId);
    case "google":
      return createGoogleGenerativeAI({ apiKey, ...(baseURL ? { baseURL } : {}) })(p.modelId);
    case "xai":
      return createXai({ apiKey, ...(baseURL ? { baseURL } : {}) })(p.modelId);
    case "openai-compatible":
      return compatible(p, auth).chatModel(p.modelId);
  }
}

export function defaultEmbeddingModel(p: ExecutableModelRef, auth: ProviderAuth): EmbeddingModel {
  const apiKey = auth.apiKey ?? "";
  const baseURL = p.baseUrl;
  switch (p.flavor) {
    case "openai":
      return createOpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) }).embeddingModel(p.modelId);
    case "google":
      return createGoogleGenerativeAI({ apiKey, ...(baseURL ? { baseURL } : {}) }).embeddingModel(p.modelId);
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
  });
}
