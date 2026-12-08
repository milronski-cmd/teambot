import type { AgentDefinition, ModelRole } from "@teambot/contracts";
import { createHttpClient, type HttpClient } from "./http.ts";
import { createPromptLoader } from "./model.ts";
import { createStore, type KnowledgeStore } from "./store.ts";
import { DEFAULT_LIMITS, type KnowledgeDeps, type KnowledgeLimits } from "./types.ts";

export type Step = "relevance" | "summary" | "confirm" | "reflect" | "evaluate";

export interface Ctx {
  deps: KnowledgeDeps;
  store: KnowledgeStore;
  http: HttpClient;
  prompt: ReturnType<typeof createPromptLoader>;
  limits: KnowledgeLimits;
  role(step: Step): ModelRole;
  now(): Date;
  /** Embeddings, or undefined when no embedding model is available (callers fall back to lexical matching). */
  embed(texts: string[]): Promise<number[][] | undefined>;
  agent(id: string): AgentDefinition | undefined;
  language(agents?: (AgentDefinition | undefined)[]): "nl" | "en";
  warn(message: string): void;
}

export function createCtx(deps: KnowledgeDeps): Ctx {
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  const now = deps.now ?? (() => new Date());
  return {
    deps,
    store: createStore(deps.db),
    http: createHttpClient(deps.fetch ?? globalThis.fetch, { timeoutMs: limits.fetchTimeoutMs }),
    prompt: createPromptLoader(deps.promptsDir),
    limits,
    role: (step) => deps.roles?.[step] ?? "cheap",
    now,
    async embed(texts) {
      if (texts.length === 0) return [];
      try {
        const out = await deps.models.embed(texts);
        return out.length === texts.length && out.every((v) => Array.isArray(v) && v.length > 0) ? out : undefined;
      } catch {
        return undefined;
      }
    },
    agent: (id) => {
      try {
        return deps.agents?.get(id);
      } catch {
        return undefined;
      }
    },
    language(agents = []) {
      const langs = agents.filter((a): a is AgentDefinition => a !== undefined).map((a) => a.language);
      if (langs.length === 0) return deps.language ?? "en";
      const nl = langs.filter((l) => l === "nl").length;
      return nl * 2 >= langs.length ? "nl" : "en";
    },
    warn(message) {
      try {
        deps.events?.publish({ type: "system", data: { level: "warn", message } });
      } catch {
        // A failing event bus must not break knowledge processing.
      }
    },
  };
}
