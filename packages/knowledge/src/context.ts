import { DEFAULT_POLICY, systemClock, type AgentDefinition, type Clock, type EmbedKind, type Locale, type ModelRole, type NewEvent } from "@teambot/contracts";
import { createRedditAuth } from "./credentials.ts";
import { createHttpClient, type HttpClient } from "./http.ts";
import { createPromptLoader } from "./model.ts";
import { createStore, type KnowledgeStore } from "./store.ts";
import { DEFAULT_LIMITS, type KnowledgeDeps, type KnowledgeLimits } from "./types.ts";

export type Step = "relevance" | "summary" | "confirm" | "reflect" | "evaluate";

/** Vectors of one embedding model, as stored next to the items. */
export interface ModelVectors {
  vectors: number[][];
  model: string;
}

export interface Ctx {
  deps: KnowledgeDeps;
  store: KnowledgeStore;
  http: HttpClient;
  prompt: ReturnType<typeof createPromptLoader>;
  limits: KnowledgeLimits;
  role(step: Step): ModelRole;
  now: Clock;
  nowIso(): string;
  /** Embeddings, or undefined when no embedding model is available (callers fall back to lexical matching). */
  embed(texts: string[], kind: EmbedKind): Promise<ModelVectors | undefined>;
  agent(id: string): AgentDefinition | undefined;
  language(agents?: (AgentDefinition | undefined)[]): Locale;
  /** The person's language (Settings.locale) for texts they read. */
  personLanguage(): Locale;
  /** The agent's own policy for "internal" actions; learning is activated automatically only when it is "always". */
  internalPolicy(agentId: string): "always" | "ask" | "never";
  /** Reddit app-only OAuth token when the vault has Reddit app credentials (cached until shortly before expiry). */
  redditToken(signal?: AbortSignal): Promise<string | undefined>;
  publish(event: NewEvent): void;
  warn(message: string): void;
}

export function createCtx(deps: KnowledgeDeps): Ctx {
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const now = deps.now ?? systemClock;
  const agent = (id: string): AgentDefinition | undefined => {
    try {
      return deps.agents?.get(id);
    } catch {
      return undefined;
    }
  };
  const publish = (event: NewEvent): void => {
    try {
      deps.events?.publish(event);
    } catch {
      // A failing event bus must not break knowledge processing.
    }
  };
  let reddit: ((signal?: AbortSignal) => Promise<string | undefined>) | undefined;
  const ctx: Ctx = {
    deps,
    store: createStore(deps.db, now),
    http: createHttpClient({
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      network: { ...(deps.lookup ? { lookup: deps.lookup } : {}), ...(deps.allowPrivateHosts ? { allowPrivateHosts: deps.allowPrivateHosts } : {}) },
      timeoutMs: limits.fetchTimeoutMs,
    }),
    prompt: createPromptLoader(deps.promptsDir),
    limits,
    role: (step) => deps.roles?.[step] ?? "cheap",
    now,
    nowIso: () => now().toISOString(),
    async embed(texts, kind) {
      if (texts.length === 0) return { vectors: [], model: "" };
      try {
        const out = await deps.models.embed(texts, { kind });
        const ok = typeof out.model === "string" && out.model !== "" && out.vectors.length === texts.length && out.vectors.every((v) => Array.isArray(v) && v.length > 0);
        return ok ? { vectors: out.vectors, model: out.model } : undefined;
      } catch {
        return undefined;
      }
    },
    agent,
    language(agents = []) {
      const langs = agents.filter((a): a is AgentDefinition => a !== undefined).map((a) => a.language);
      if (langs.length === 0) return deps.language ?? "en";
      const nl = langs.filter((l) => l === "nl").length;
      return nl * 2 >= langs.length ? "nl" : "en";
    },
    personLanguage: () => deps.locale?.() ?? deps.language ?? "en",
    internalPolicy(agentId) {
      const a = agent(agentId);
      return a?.access.policy.internal ?? DEFAULT_POLICY.internal;
    },
    redditToken(signal) {
      reddit ??= createRedditAuth(ctx);
      return reddit(signal);
    },
    publish,
    warn(message) {
      publish({ type: "system", data: { level: "warn", message } });
    },
  };
  return ctx;
}
