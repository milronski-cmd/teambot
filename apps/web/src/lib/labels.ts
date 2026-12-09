import type { Locale, ModelChoice, ModelRole, ProviderStatus } from "@teambot/contracts";
import { translate } from "../i18n/i18n.tsx";
import { humanize } from "./step-log.ts";

/**
 * A task type (free kebab-case text the engine's understand step picks, e.g. "seo-audit") as a label: the translation
 * when we have one, otherwise the id made readable. "general" means no particular type and gets no label.
 */
export function taskTypeLabel(locale: Locale, type: string | undefined): string | undefined {
  if (!type || type === "general") return undefined;
  const key = `taskType.${type}`;
  const label = translate(locale, key);
  return label === key ? humanize(type) : label;
}

const KNOWN_PROVIDERS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  openrouter: "OpenRouter",
  ollama: "Ollama",
  "openai-compatible": "OpenAI-compatible",
  transformers: "Transformers.js",
};

const KNOWN_SERVICES: Record<string, string> = {
  "google-search-console": "Google Search Console",
  "google-analytics": "Google Analytics",
  "google-ads": "Google Ads",
  google: "Google",
  "microsoft-365": "Microsoft 365",
  microsoft: "Microsoft",
  github: "GitHub",
  gitlab: "GitLab",
  wordpress: "WordPress",
  linkedin: "LinkedIn",
  youtube: "YouTube",
  openai: "OpenAI",
  webpush: "Web Push",
};

/**
 * A login's service id ("microsoft-365", free kebab-case text) as people know it: a known name, otherwise the id made
 * readable. Undefined when it would only repeat the login's own label.
 */
export function serviceLabel(service: string, loginLabel?: string): string | undefined {
  const id = service.trim();
  if (!id) return undefined;
  const name = KNOWN_SERVICES[id.toLowerCase()] ?? humanize(id);
  return loginLabel && name.toLowerCase() === loginLabel.trim().toLowerCase() ? undefined : name;
}

/** Subscription CLIs run through a driver ("cli:claude-code"): the driver is the model people know. */
const KNOWN_DRIVERS: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };

/** The CLI's own model after the driver ("cli:claude-code/haiku"): an alias reads as a name ("Haiku"), a full id stays. */
const cliModelLabel = (sub: string) => (/^[a-z]+$/.test(sub) ? sub.charAt(0).toUpperCase() + sub.slice(1) : sub);

export interface ModelName {
  /** Provider label ("Anthropic", the name of the person's own endpoint). */
  provider?: string;
  /** Model name without the provider prefix ("claude-sonnet-5-5"). */
  model?: string;
  /** The routing role when the ref was "role:<role>". */
  role?: ModelRole;
  /** The ref as stored ("role:act", "anthropic:claude-…"). */
  ref: string;
}

/** Resolves "role:act" through the routing table and names the provider, so people see a model, not a ref. */
export function modelName(ref: string, ctx: { routing?: Partial<Record<ModelRole, ModelChoice>>; providers?: ProviderStatus[]; providerLabels?: Record<string, string | undefined> }): ModelName {
  let role: ModelRole | undefined;
  let target = ref;
  if (ref.startsWith("role:")) {
    role = ref.slice(5) as ModelRole;
    const routed = ctx.routing?.[role]?.primary;
    if (!routed) return { role, ref };
    target = routed;
  }
  const i = target.indexOf(":");
  if (i < 0) return { model: target, ref, ...(role ? { role } : {}) };
  const providerId = target.slice(0, i);
  let model = target.slice(i + 1);
  if (providerId === "openai-compatible" && model.includes("#")) model = model.slice(model.indexOf("#") + 1);
  if (providerId === "cli" || providerId === "acp") {
    const slash = model.indexOf("/");
    const driverId = slash < 0 ? model : model.slice(0, slash);
    const sub = slash < 0 ? "" : model.slice(slash + 1).trim();
    const driver = ctx.providers?.find((p) => p.id === `${providerId}:${driverId}`)?.label ?? KNOWN_DRIVERS[driverId] ?? humanize(driverId);
    return { provider: driver, ...(sub ? { model: cliModelLabel(sub) } : {}), ref, ...(role ? { role } : {}) };
  }
  const status = ctx.providers?.find((p) => p.id === providerId);
  const provider = ctx.providerLabels?.[providerId] ?? status?.label ?? KNOWN_PROVIDERS[providerId] ?? humanize(providerId);
  return { provider, model, ref, ...(role ? { role } : {}) };
}
