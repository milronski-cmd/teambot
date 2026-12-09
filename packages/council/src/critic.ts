import type { AgentDefinition, ChatMessage, Evidence, GenerateRequest, ModelGateway, ModelRef, ModelRole } from "@teambot/contracts";
import type { z } from "zod";

const MODEL_FAMILIES: [RegExp, string][] = [
  [/^claude/, "anthropic"],
  [/^(gpt|chatgpt|codex|o\d)/, "openai"],
  [/^(gemini|gemma)/, "google"],
  [/^grok/, "xai"],
  [/^(llama|meta-llama)/, "meta"],
  [/^(qwen|qwq)/, "alibaba"],
  [/^(mistral|mixtral|magistral|devstral|codestral|ministral|pixtral)/, "mistral"],
  [/^deepseek/, "deepseek"],
  [/^phi/, "microsoft"],
  [/^(command|aya)/, "cohere"],
  [/^(kimi|moonshot)/, "moonshot"],
  [/^glm/, "zhipu"],
  [/^nemotron/, "nvidia"],
  [/^granite/, "ibm"],
  [/^minimax/, "minimax"],
];

const VENDOR_ALIASES: Record<string, string> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "google",
  xai: "xai",
  "x-ai": "xai",
  meta: "meta",
  "meta-llama": "meta",
  mistral: "mistral",
  mistralai: "mistral",
  qwen: "alibaba",
  alibaba: "alibaba",
  deepseek: "deepseek",
  "deepseek-ai": "deepseek",
  cohere: "cohere",
  moonshot: "moonshot",
  moonshotai: "moonshot",
  zhipu: "zhipu",
  "z-ai": "zhipu",
  "zai-org": "zhipu",
  microsoft: "microsoft",
  nvidia: "nvidia",
  ibm: "ibm",
  "ibm-granite": "ibm",
  minimax: "minimax",
  minimaxai: "minimax",
};

/** Providers that only serve their own models: the provider id is the vendor. */
const FIRST_PARTY = new Set(["anthropic", "openai", "google", "xai", "mistral", "deepseek", "cohere", "moonshot", "zhipu"]);

const AGENT_CLIS: [RegExp, string][] = [
  [/claude/, "anthropic"],
  [/codex/, "openai"],
  [/gemini/, "google"],
  [/qwen/, "alibaba"],
  [/grok/, "xai"],
];

/**
 * The vendor family of a model name as hosts write it: "meta-llama/Llama-4-Maverick", "Qwen/Qwen3-235B",
 * "accounts/fireworks/models/llama-v3p1-70b", "us.anthropic.claude-sonnet-4" (Bedrock), "gpt-oss-120b".
 */
export function familyOfModelName(name: string): string | undefined {
  const segments = name.toLowerCase().split("/").filter(Boolean);
  if (segments.length > 1 && VENDOR_ALIASES[segments[0]!]) return VENDOR_ALIASES[segments[0]!];
  const last = segments.at(-1) ?? "";
  const dotted = /^(?:[a-z]{2}\.)?([a-z-]+)\.(.+)$/.exec(last);
  if (dotted && VENDOR_ALIASES[dotted[1]!]) return VENDOR_ALIASES[dotted[1]!];
  return MODEL_FAMILIES.find(([re]) => re.test(last))?.[1];
}

/**
 * The vendor family behind a model reference. Two refs with the same family are "the same provider" for the
 * council's independence rule, even when routed differently (openrouter:anthropic/... = cli:claude-code =
 * anthropic:...). Hosts of open models (groq, together, fireworks, deepinfra, ollama, local and custom
 * OpenAI-compatible endpoints, bedrock, vertex, azure) count by the family of the model they serve, so
 * "groq:llama-4" and "ollama:llama3.3" are both "meta". An unknown model keeps its own ref as family.
 * "role:<role>" refs must be resolved first (resolveRef).
 */
export function providerFamily(ref: string): string {
  const i = ref.indexOf(":");
  const provider = (i < 0 ? ref : ref.slice(0, i)).toLowerCase();
  const rest = i < 0 ? "" : ref.slice(i + 1);
  if (provider === "cli" || provider === "acp") {
    return AGENT_CLIS.find(([re]) => re.test(rest.toLowerCase()))?.[1] ?? `${provider}:${rest}`;
  }
  if (provider === "openrouter") {
    const vendor = rest.split("/")[0]?.toLowerCase() ?? "";
    return VENDOR_ALIASES[vendor] ?? familyOfModelName(rest) ?? `${provider}:${rest}`;
  }
  const vendor = VENDOR_ALIASES[provider];
  if (vendor && FIRST_PARTY.has(vendor)) return vendor;
  const model = rest.includes("#") ? rest.slice(rest.lastIndexOf("#") + 1) : rest;
  return familyOfModelName(model) ?? `${provider}:${model}`;
}

export function sameProvider(a: string, b: string): boolean {
  return providerFamily(a) === providerFamily(b);
}

/** Evidence counts only when it comes from a data source; an agent's own assertion is not data. */
export function hasData(evidence: readonly Evidence[]): boolean {
  return evidence.some((e) => e.source.kind !== "agent");
}

const ROLE_PREFIX = "role:";

/** Resolves a "role:<role>" ref to the model routing picks; other refs pass through. undefined when unresolvable. */
export async function resolveRef(models: Pick<ModelGateway, "resolve">, ref: ModelRef | undefined): Promise<ModelRef | undefined> {
  if (!ref?.startsWith(ROLE_PREFIX)) return ref;
  try {
    return await models.resolve(ref.slice(ROLE_PREFIX.length) as ModelRole);
  } catch {
    return undefined;
  }
}

/** The models the proposing agent may have run on: its primary and its fallbacks, role refs resolved. */
export interface ProposerModels {
  primary: ModelRef | undefined;
  fallbacks: ModelRef[];
}

export async function proposerModels(models: Pick<ModelGateway, "resolve">, agent: AgentDefinition | undefined): Promise<ProposerModels> {
  if (!agent) return { primary: undefined, fallbacks: [] };
  const primary = await resolveRef(models, agent.model.primary);
  const fallbacks: ModelRef[] = [];
  for (const ref of agent.model.fallback) {
    const resolved = await resolveRef(models, ref);
    if (resolved) fallbacks.push(resolved);
  }
  return { primary, fallbacks };
}

/** Candidate critic models in preference order: the agent's criticModel, configured extras, then role "critic". */
export async function criticCandidates(
  models: Pick<ModelGateway, "resolve">,
  agent: AgentDefinition | undefined,
  extra: readonly ModelRef[] = [],
): Promise<ModelRef[]> {
  const out: ModelRef[] = [];
  for (const ref of [agent?.criticModel, ...extra]) {
    const resolved = await resolveRef(models, ref);
    if (resolved) out.push(resolved);
  }
  const role = await resolveRef(models, `${ROLE_PREFIX}critic`);
  if (role) out.push(role);
  return [...new Set(out)];
}

export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const body = fenced?.[1] ?? text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("no JSON object in model output");
  return JSON.parse(body.slice(start, end + 1));
}

export type CriticRun<T> =
  | { ok: true; value: T; model: ModelRef; independent: boolean }
  | { ok: false; errors: string[]; tried: ModelRef[] };

/**
 * Runs a critic call, preferring candidates from another vendor family than every model the proposer may have run
 * on (primary and fallbacks), then candidates that differ from the primary only, and a same-provider candidate only
 * when no independent one works. `independent` reports what actually ran: when the gateway substitutes a model from
 * the proposer's provider, the next independent candidate is tried and the substituted answer is kept only as the
 * same-provider fallback.
 */
export async function runCritic<T>(opts: {
  models: Pick<ModelGateway, "generate">;
  candidates: readonly ModelRef[];
  proposer: ProposerModels;
  schema: z.ZodType<T>;
  jsonSchema: Record<string, unknown>;
  system: string;
  user: string;
  agentId?: string;
}): Promise<CriticRun<T>> {
  const primary = opts.proposer.primary;
  const proposerFamilies = new Set([primary, ...opts.proposer.fallbacks].filter((r): r is ModelRef => !!r).map(providerFamily));
  const ofPrimary = (ref: ModelRef): boolean => !!primary && sameProvider(ref, primary);
  const fullyIndependent = opts.candidates.filter((c) => !proposerFamilies.has(providerFamily(c)));
  const independentOfPrimary = opts.candidates.filter((c) => !ofPrimary(c) && proposerFamilies.has(providerFamily(c)));
  const samePrimary = opts.candidates.filter(ofPrimary);
  const errors: string[] = [];
  const tried: ModelRef[] = [];
  const messages: ChatMessage[] = [{ role: "user", parts: [{ type: "text", text: opts.user }] }];
  let substituted: CriticRun<T> | undefined;
  for (const model of [...fullyIndependent, ...independentOfPrimary, ...samePrimary]) {
    if (substituted && ofPrimary(model)) break;
    tried.push(model);
    const req: GenerateRequest = { model, system: opts.system, messages, responseSchema: opts.jsonSchema, maxOutputTokens: 2000 };
    if (opts.agentId) req.agentId = opts.agentId;
    try {
      const res = await opts.models.generate(req);
      const raw = res.json ?? extractJson(res.text);
      const parsed = opts.schema.safeParse(raw);
      if (!parsed.success) {
        errors.push(`${model}: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}`);
        continue;
      }
      const used = res.model || model;
      const run: CriticRun<T> = { ok: true, value: parsed.data, model: used, independent: primary ? !sameProvider(used, primary) : false };
      if (primary && !run.independent && !ofPrimary(model)) {
        substituted ??= run;
        continue;
      }
      return run;
    } catch (err) {
      errors.push(`${model}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return substituted ?? { ok: false, errors, tried };
}
