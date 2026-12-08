import type { ModelRef } from "@teambot/contracts";
import { InvalidModelRefError } from "./errors.ts";

/** How a provider is reached. "openai-compatible" covers OpenRouter, Ollama, LM Studio, llama.cpp and custom endpoints. */
export type ProviderFlavor = "anthropic" | "openai" | "google" | "xai" | "openai-compatible";

export interface ExecutableModelRef {
  ref: ModelRef;
  kind: "api" | "local";
  /** Provider id: the vault secret id, status id and settings key. */
  provider: string;
  flavor: ProviderFlavor;
  modelId: string;
  baseUrl?: string;
}

export interface EmbedderModelRef {
  ref: ModelRef;
  kind: "embedder";
  provider: "transformers";
  modelId: string;
}

export interface DriverModelRef {
  ref: ModelRef;
  kind: "driver";
  /** "cli" or "acp" */
  via: "cli" | "acp";
  provider: string;
  command: string;
}

export type ParsedModelRef = ExecutableModelRef | EmbedderModelRef | DriverModelRef;

/**
 * Provider settings, as in Settings.providers (enabled, baseUrl) plus what a custom endpoint needs.
 * CONTRACT-PROPOSAL: Settings.providers[id] gains `compatible?: "openai"` and `label?` so users can add
 * their own OpenAI-compatible endpoints (DeepSeek, Groq, a LAN llama.cpp box) under their own id.
 */
export interface ProviderSettings {
  enabled?: boolean;
  baseUrl?: string;
  label?: string;
  compatible?: "openai";
}

interface BuiltinProvider {
  flavor: ProviderFlavor;
  kind: "api" | "local";
  label: string;
  baseUrl?: string;
  needsKey: boolean;
}

export const BUILTIN_PROVIDERS: Readonly<Record<string, BuiltinProvider>> = {
  anthropic: { flavor: "anthropic", kind: "api", label: "Anthropic", needsKey: true },
  openai: { flavor: "openai", kind: "api", label: "OpenAI", needsKey: true },
  google: { flavor: "google", kind: "api", label: "Google Gemini", needsKey: true },
  xai: { flavor: "xai", kind: "api", label: "xAI", needsKey: true },
  openrouter: { flavor: "openai-compatible", kind: "api", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", needsKey: true },
  ollama: { flavor: "openai-compatible", kind: "local", label: "Ollama", baseUrl: "http://127.0.0.1:11434/v1", needsKey: false },
  lmstudio: { flavor: "openai-compatible", kind: "local", label: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1", needsKey: false },
  llamacpp: { flavor: "openai-compatible", kind: "local", label: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1", needsKey: false },
};

export const DEFAULT_EMBEDDING_MODEL: ModelRef = "transformers:Xenova/multilingual-e5-small";

/** Hugging Face model ids become paths under the model cache, so they must not climb out of it. */
const HF_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/;

/** True for loopback, private-range and *.local hosts: such endpoints cost nothing and keep data on the LAN. */
export function isLocalUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  if (host === "localhost" || host === "::1" || host.endsWith(".local") || host.endsWith(".localhost")) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/**
 * Parses the ModelRef forms from contracts/src/provider.ts:
 *  anthropic:/openai:/google:/xai:<model>, openrouter:<vendor>/<model>, ollama:/lmstudio:/llamacpp:<model>,
 *  openai-compatible:<baseUrl>#<model>, transformers:<hf-model> (local embeddings), cli:<name>, acp:<command>,
 *  and <custom-id>:<model> for providers configured with compatible "openai" and a baseUrl.
 */
export function parseModelRef(ref: ModelRef, providers: Record<string, ProviderSettings> = {}): ParsedModelRef {
  const colon = ref.indexOf(":");
  if (colon <= 0 || colon === ref.length - 1) throw new InvalidModelRefError(ref, "expected <provider>:<model>");
  const prefix = ref.slice(0, colon);
  const rest = ref.slice(colon + 1);

  if (prefix === "cli" || prefix === "acp") return { ref, kind: "driver", via: prefix, provider: `${prefix}:${rest}`, command: rest };
  if (prefix === "transformers") {
    if (!HF_MODEL_ID.test(rest)) throw new InvalidModelRefError(ref, "expected transformers:<org>/<model> (letters, digits, . _ -)");
    return { ref, kind: "embedder", provider: "transformers", modelId: rest };
  }

  if (prefix === "openai-compatible") {
    const hash = rest.lastIndexOf("#");
    if (hash <= 0 || hash === rest.length - 1) throw new InvalidModelRefError(ref, "expected openai-compatible:<baseUrl>#<model>");
    const baseUrl = rest.slice(0, hash).replace(/\/+$/, "");
    let origin: string;
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      throw new InvalidModelRefError(ref, "base URL is not a valid URL");
    }
    return { ref, kind: isLocalUrl(baseUrl) ? "local" : "api", provider: `openai-compatible:${origin}`, flavor: "openai-compatible", modelId: rest.slice(hash + 1), baseUrl };
  }

  const builtin = BUILTIN_PROVIDERS[prefix];
  const settings = providers[prefix];
  if (builtin) {
    const baseUrl = settings?.baseUrl?.replace(/\/+$/, "") ?? builtin.baseUrl;
    const kind = builtin.kind === "local" && baseUrl && !isLocalUrl(baseUrl) ? "api" : builtin.kind;
    return { ref, kind, provider: prefix, flavor: builtin.flavor, modelId: rest, ...(baseUrl ? { baseUrl } : {}) };
  }
  if (settings?.compatible === "openai" && settings.baseUrl) {
    const baseUrl = settings.baseUrl.replace(/\/+$/, "");
    return { ref, kind: isLocalUrl(baseUrl) ? "local" : "api", provider: prefix, flavor: "openai-compatible", modelId: rest, baseUrl };
  }
  throw new InvalidModelRefError(ref, `unknown provider "${prefix}"`);
}

/** Whether calls to this provider need an API key from the vault before they can be made. */
export function needsKey(p: ExecutableModelRef): boolean {
  const builtin = BUILTIN_PROVIDERS[p.provider];
  if (builtin) return builtin.needsKey && p.kind === "api";
  return false;
}

export function providerLabel(id: string, settings?: ProviderSettings): string {
  if (settings?.label) return settings.label;
  if (BUILTIN_PROVIDERS[id]) return BUILTIN_PROVIDERS[id].label;
  if (id === "transformers") return "Local embeddings (transformers.js)";
  if (id.startsWith("openai-compatible:")) return id.slice("openai-compatible:".length);
  return id;
}

/**
 * The model behind a ref, independent of the route: "openrouter:anthropic/claude-sonnet-4.5" and
 * "anthropic:claude-sonnet-4-5" share one base model.
 */
export function baseModelOf(p: ParsedModelRef): string {
  const id = "modelId" in p ? p.modelId : p.command;
  const slash = id.lastIndexOf("/");
  return (slash >= 0 ? id.slice(slash + 1) : id).toLowerCase().replace(/\[1m\]$/, "").replace(/[._]/g, "-");
}
