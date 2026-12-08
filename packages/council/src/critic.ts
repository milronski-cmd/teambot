import type { AgentDefinition, ChatMessage, Evidence, GenerateRequest, ModelGateway, ModelRef } from "@teambot/contracts";
import type { z } from "zod";

const MODEL_FAMILIES: [RegExp, string][] = [
  [/^claude/, "anthropic"],
  [/^(gpt|chatgpt|codex|o\d)/, "openai"],
  [/^(gemini|gemma)/, "google"],
  [/^grok/, "xai"],
  [/^(llama|meta-llama)/, "meta"],
  [/^(qwen|qwq)/, "alibaba"],
  [/^(mistral|mixtral|magistral|devstral|codestral|ministral)/, "mistral"],
  [/^deepseek/, "deepseek"],
  [/^phi/, "microsoft"],
  [/^command/, "cohere"],
  [/^(kimi|moonshot)/, "moonshot"],
  [/^glm/, "zhipu"],
];

const VENDOR_ALIASES: Record<string, string> = {
  "meta-llama": "meta",
  "x-ai": "xai",
  mistralai: "mistral",
  qwen: "alibaba",
  moonshotai: "moonshot",
  "z-ai": "zhipu",
  "google-vertex": "google",
  vertex: "google",
  azure: "openai",
};

const AGENT_CLIS: [RegExp, string][] = [
  [/claude/, "anthropic"],
  [/codex/, "openai"],
  [/gemini/, "google"],
  [/qwen/, "alibaba"],
  [/grok/, "xai"],
];

const LOCAL_PROVIDERS = new Set(["ollama", "openai-compatible", "lmstudio", "llamacpp", "llama-cpp", "vllm", "local"]);

function familyOfModelName(name: string): string | undefined {
  const base = name.toLowerCase().split("/").pop() ?? "";
  return MODEL_FAMILIES.find(([re]) => re.test(base))?.[1];
}

/**
 * The vendor family behind a model reference. Two refs with the same family are "the same provider" for the
 * council's independence rule, even when routed differently (openrouter:anthropic/... vs anthropic:...).
 */
export function providerFamily(ref: string): string {
  const i = ref.indexOf(":");
  const provider = (i < 0 ? ref : ref.slice(0, i)).toLowerCase();
  const rest = i < 0 ? "" : ref.slice(i + 1);
  if (provider === "openrouter") {
    const vendor = rest.split("/")[0]?.toLowerCase() ?? "";
    return VENDOR_ALIASES[vendor] ?? (vendor || provider);
  }
  if (provider === "cli" || provider === "acp") {
    return AGENT_CLIS.find(([re]) => re.test(rest.toLowerCase()))?.[1] ?? `${provider}:${rest}`;
  }
  if (LOCAL_PROVIDERS.has(provider)) {
    const model = rest.includes("#") ? rest.slice(rest.lastIndexOf("#") + 1) : rest;
    return familyOfModelName(model) ?? `${provider}:${model}`;
  }
  return VENDOR_ALIASES[provider] ?? (provider === "bedrock" ? (familyOfModelName(rest.replace(/^[a-z]+\./, "")) ?? provider) : provider);
}

export function sameProvider(a: string, b: string): boolean {
  return providerFamily(a) === providerFamily(b);
}

/** Evidence counts only when it comes from a data source; an agent's own assertion is not data. */
export function hasData(evidence: readonly Evidence[]): boolean {
  return evidence.some((e) => e.source.kind !== "agent");
}

/** Candidate critic models in preference order: the agent's criticModel, configured extras, then role "critic". */
export async function criticCandidates(
  models: Pick<ModelGateway, "resolve">,
  agent: AgentDefinition | undefined,
  extra: readonly ModelRef[] = [],
): Promise<ModelRef[]> {
  const out: ModelRef[] = [];
  if (agent?.criticModel) out.push(agent.criticModel);
  out.push(...extra);
  try {
    out.push(await models.resolve("critic"));
  } catch {
    // No critic role configured; the remaining candidates decide.
  }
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
 * Runs a critic call on the first candidate from another provider than the proposer; falls back to
 * same-provider candidates only when no independent one works. `independent` reports what actually ran:
 * when the gateway substitutes a model from the proposer's provider, the next independent candidate is tried
 * and the substituted answer is kept only as the same-provider fallback.
 */
export async function runCritic<T>(opts: {
  models: Pick<ModelGateway, "generate">;
  candidates: readonly ModelRef[];
  proposer: ModelRef | undefined;
  schema: z.ZodType<T>;
  jsonSchema: Record<string, unknown>;
  system: string;
  user: string;
  agentId?: string;
}): Promise<CriticRun<T>> {
  const { proposer } = opts;
  const independent = proposer ? opts.candidates.filter((c) => !sameProvider(c, proposer)) : [...opts.candidates];
  const fallback = proposer ? opts.candidates.filter((c) => sameProvider(c, proposer)) : [];
  const errors: string[] = [];
  const tried: ModelRef[] = [];
  const messages: ChatMessage[] = [{ role: "user", parts: [{ type: "text", text: opts.user }] }];
  let substituted: CriticRun<T> | undefined;
  for (const model of [...independent, ...fallback]) {
    if (substituted && proposer && sameProvider(model, proposer)) break;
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
      const run: CriticRun<T> = { ok: true, value: parsed.data, model: used, independent: proposer ? !sameProvider(used, proposer) : false };
      if (proposer && !run.independent && !sameProvider(model, proposer)) {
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
