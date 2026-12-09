import { driverRefParts, type ModelRef, type ProviderSettings } from "@teambot/contracts";
import { InvalidModelRefError } from "./errors.ts";

/** How a provider is reached. "openai-compatible" covers OpenRouter, Groq, Mistral, DeepSeek, local servers and custom endpoints. */
export type ProviderFlavor = "anthropic" | "openai" | "google" | "xai" | "openai-compatible";

/** Settings.providers as the gateway reads them; every field is optional so partial settings still parse. */
export type ProviderSettingsMap = Readonly<Record<string, Partial<ProviderSettings>>>;

export interface ExecutableModelRef {
  ref: ModelRef;
  kind: "api" | "local";
  /** Provider id: settings key, status id and vault login providerLoginId(provider). */
  provider: string;
  flavor: ProviderFlavor;
  modelId: string;
  baseUrl?: string;
  /** Whether a call needs an API key from the vault (no key = the candidate is skipped as "no-key"). */
  needsKey: boolean;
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
  via: "cli" | "acp";
  /** The driver id (ExternalAgentDriver.id): the ref without its model part. */
  provider: string;
  command: string;
  /** The CLI model of "cli:<name>/<model>". */
  model?: string;
}

export type ParsedModelRef = ExecutableModelRef | EmbedderModelRef | DriverModelRef;

interface BuiltinProvider {
  flavor: ProviderFlavor;
  kind: "api" | "local";
  label: string;
  baseUrl?: string;
}

export const BUILTIN_PROVIDERS: Readonly<Record<string, BuiltinProvider>> = {
  anthropic: { flavor: "anthropic", kind: "api", label: "Anthropic" },
  openai: { flavor: "openai", kind: "api", label: "OpenAI" },
  google: { flavor: "google", kind: "api", label: "Google Gemini" },
  xai: { flavor: "xai", kind: "api", label: "xAI" },
  openrouter: { flavor: "openai-compatible", kind: "api", label: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1" },
  groq: { flavor: "openai-compatible", kind: "api", label: "Groq", baseUrl: "https://api.groq.com/openai/v1" },
  mistral: { flavor: "openai-compatible", kind: "api", label: "Mistral", baseUrl: "https://api.mistral.ai/v1" },
  deepseek: { flavor: "openai-compatible", kind: "api", label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1" },
  ollama: { flavor: "openai-compatible", kind: "local", label: "Ollama", baseUrl: "http://127.0.0.1:11434/v1" },
  lmstudio: { flavor: "openai-compatible", kind: "local", label: "LM Studio", baseUrl: "http://127.0.0.1:1234/v1" },
  llamacpp: { flavor: "openai-compatible", kind: "local", label: "llama.cpp", baseUrl: "http://127.0.0.1:8080/v1" },
};

export const DEFAULT_EMBEDDING_MODEL: ModelRef = "transformers:Xenova/multilingual-e5-small";
/** Download size of DEFAULT_EMBEDDING_MODEL at dtype q8 (weights plus tokenizer). */
export const DEFAULT_EMBEDDING_MODEL_MB = 130;

/** Prefixes with a fixed meaning; a custom provider id cannot take them over. */
const RESERVED = new Set(["cli", "acp", "transformers", "openai-compatible", "role"]);

/** Hugging Face model ids become paths under the model cache, so they must not climb out of it. */
const HF_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/;

function isLocalIpv4(host: string): boolean {
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
}

/** Expands an IPv6 literal (as normalised by URL) into its eight 16-bit groups, or undefined. */
function ipv6Groups(host: string): number[] | undefined {
  if (!host.includes(":")) return undefined;
  const [head, tail, extra] = host.split("::");
  if (extra !== undefined) return undefined;
  const parse = (s: string | undefined) => (s ? s.split(":").map((g) => Number.parseInt(g, 16)) : []);
  const h = parse(head);
  const t = parse(tail);
  const gap = 8 - h.length - t.length;
  if (tail !== undefined && gap < 1) return undefined;
  const groups = tail === undefined ? h : [...h, ...Array<number>(gap).fill(0), ...t];
  return groups.length === 8 && groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : undefined;
}

/**
 * True for loopback, unspecified, private-range, link-local and *.local hosts, IPv4 and IPv6: such endpoints cost
 * nothing and keep data on the machine or the LAN.
 */
export function isLocalUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".local") || host.endsWith(".localhost")) return true;
  if (isLocalIpv4(host)) return true;
  const g = ipv6Groups(host);
  if (!g) return false;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true;
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isLocalIpv4(`${g6 >> 8}.${g6 & 0xff}.${g7 >> 8}.${g7 & 0xff}`);
  }
  return (g0 & 0xfe00) === 0xfc00 || (g0 & 0xffc0) === 0xfe80;
}

const trimSlash = (u: string): string => u.replace(/\/+$/, "");

/** A CLI model name or alias ("haiku", "claude-haiku-4-5", "sonnet[1m]"). */
const CLI_MODEL = /^[A-Za-z0-9][A-Za-z0-9._[\]-]*$/;

/**
 * Parses the ModelRef forms from contracts/src/provider.ts:
 *  anthropic:/openai:/google:/xai:<model>, openrouter:<vendor>/<model>, groq:/mistral:/deepseek:<model>,
 *  ollama:/lmstudio:/llamacpp:<model>, openai-compatible:<baseUrl>#<model>, transformers:<hf-model> (local
 *  embeddings), cli:<name>[/<model>], acp:<command>, and <custom-id>:<model> for providers in Settings.providers with
 *  compatible "openai" and a baseUrl. "role:<role>" refs are resolved through routing before they get here.
 */
export function parseModelRef(ref: ModelRef, providers: ProviderSettingsMap = {}): ParsedModelRef {
  const colon = ref.indexOf(":");
  if (colon <= 0 || colon === ref.length - 1) throw new InvalidModelRefError(ref, "expected <provider>:<model>");
  const prefix = ref.slice(0, colon);
  const rest = ref.slice(colon + 1);

  if (prefix === "role") throw new InvalidModelRefError(ref, "role refs are resolved through the routing policy");
  if (prefix === "cli" || prefix === "acp") {
    const { driver, model } = driverRefParts(ref);
    if (model !== undefined && !CLI_MODEL.test(model)) throw new InvalidModelRefError(ref, "expected cli:<name>/<model> (letters, digits, . _ - [ ])");
    return { ref, kind: "driver", via: prefix, provider: driver, command: driver.slice(colon + 1), ...(model ? { model } : {}) };
  }
  if (prefix === "transformers") {
    if (!HF_MODEL_ID.test(rest)) throw new InvalidModelRefError(ref, "expected transformers:<org>/<model> (letters, digits, . _ -)");
    return { ref, kind: "embedder", provider: "transformers", modelId: rest };
  }

  if (prefix === "openai-compatible") {
    const hash = rest.lastIndexOf("#");
    if (hash <= 0 || hash === rest.length - 1) throw new InvalidModelRefError(ref, "expected openai-compatible:<baseUrl>#<model>");
    const baseUrl = trimSlash(rest.slice(0, hash));
    let origin: string;
    try {
      origin = new URL(baseUrl).origin;
    } catch {
      throw new InvalidModelRefError(ref, "base URL is not a valid URL");
    }
    const provider = `openai-compatible:${origin}`;
    const kind = isLocalUrl(baseUrl) ? "local" : "api";
    return { ref, kind, provider, flavor: "openai-compatible", modelId: rest.slice(hash + 1), baseUrl, needsKey: providers[provider]?.needsKey ?? kind === "api" };
  }

  const builtin = BUILTIN_PROVIDERS[prefix];
  const settings = providers[prefix];
  if (builtin) {
    const baseUrl = settings?.baseUrl ? trimSlash(settings.baseUrl) : builtin.baseUrl;
    const kind = builtin.kind === "local" && baseUrl && !isLocalUrl(baseUrl) ? "api" : builtin.kind;
    const needsKey = builtin.kind === "api" ? true : (settings?.needsKey ?? kind === "api");
    return { ref, kind, provider: prefix, flavor: builtin.flavor, modelId: rest, ...(baseUrl ? { baseUrl } : {}), needsKey };
  }
  if (settings?.compatible === "openai" && !RESERVED.has(prefix)) {
    if (!settings.baseUrl) throw new InvalidModelRefError(ref, `custom provider "${prefix}" has no baseUrl`);
    const baseUrl = trimSlash(settings.baseUrl);
    const kind = isLocalUrl(baseUrl) ? "local" : "api";
    return { ref, kind, provider: prefix, flavor: "openai-compatible", modelId: rest, baseUrl, needsKey: settings.needsKey ?? kind === "api" };
  }
  throw new InvalidModelRefError(ref, `unknown provider "${prefix}"`);
}

export function providerLabel(id: string, settings?: Partial<ProviderSettings>): string {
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
  const id = "modelId" in p ? p.modelId : (p.model ?? p.command);
  const slash = id.lastIndexOf("/");
  return (slash >= 0 ? id.slice(slash + 1) : id).toLowerCase().replace(/\[1m\]$/, "").replace(/[._]/g, "-");
}
