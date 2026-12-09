// Adapted from OpenMausBot server/prices.ts and server/model-prices.ts (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)
import type { ChatPart, GenerateRequest, Usage } from "@teambot/contracts";
import table from "./prices.json" with { type: "json" };
import type { ParsedModelRef } from "./model-ref.ts";

export interface RateCard {
  inputPerMillion: number;
  outputPerMillion: number;
  /** Cache reads; default the input rate. */
  cachedInputPerMillion?: number;
  /** Cache writes (Anthropic: 1.25x input for the 5-minute cache); default the input rate. */
  cacheWritePerMillion?: number;
}

export interface ModelPrice extends RateCard {
  /** Long-context rates: the highest tier whose threshold the prompt's input tokens exceed applies to the whole call. */
  tiers?: ReadonlyArray<RateCard & { aboveInputTokens: number }>;
}

interface ListPrice extends ModelPrice {
  asOf?: string;
  source?: string;
  changes?: ReadonlyArray<ModelPrice & { from: string }>;
}

const BUNDLED: Readonly<Record<string, ListPrice>> = table.prices;

/** Price keys are lowercase model ids ("claude-opus-5"), or "<vendor>/<model>" for OpenRouter. */
export type PriceList = Record<string, ModelPrice>;

const pick = (p: ModelPrice): ModelPrice => ({
  inputPerMillion: p.inputPerMillion,
  outputPerMillion: p.outputPerMillion,
  ...(p.cachedInputPerMillion !== undefined ? { cachedInputPerMillion: p.cachedInputPerMillion } : {}),
  ...(p.cacheWritePerMillion !== undefined ? { cacheWritePerMillion: p.cacheWritePerMillion } : {}),
  ...(p.tiers ? { tiers: p.tiers } : {}),
});

/**
 * Price for a model: operator overrides ("<provider>:<model>" or "<model>") first, then the bundled list
 * price that applied on `at`. Local models cost nothing. Returns undefined when the price is unknown.
 */
export function priceFor(p: ParsedModelRef, overrides: PriceList = {}, at: Date = new Date()): ModelPrice | undefined {
  if (p.kind === "local" || p.kind === "embedder") return { inputPerMillion: 0, outputPerMillion: 0 };
  if (p.kind === "driver") return undefined;
  const model = p.modelId.trim().toLowerCase();
  const own = (key: string) => (Object.hasOwn(overrides, key) ? overrides[key] : undefined);
  const override = own(`${p.provider}:${model}`) ?? own(model);
  if (override) return pick(override);
  const entry = Object.hasOwn(BUNDLED, model) ? BUNDLED[model] : undefined;
  if (!entry) return undefined;
  const day = at.toISOString().slice(0, 10);
  return pick(entry.changes?.filter((c) => c.from <= day).at(-1) ?? entry);
}

const clean = (v: number | undefined): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0);

/** Tokens of one call as the price formula needs them; inputTokens includes cache reads and cache writes. */
export interface BillableTokens {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
}

function rateFor(price: ModelPrice, inputTokens: number): RateCard {
  const tier = [...(price.tiers ?? [])].sort((a, b) => b.aboveInputTokens - a.aboveInputTokens).find((t) => inputTokens > t.aboveInputTokens);
  return tier ?? price;
}

/** USD for one call: fresh input, cache reads and cache writes each at their own rate, plus output. */
export function costUsd(price: ModelPrice, usage: BillableTokens): number {
  const input = clean(usage.inputTokens);
  const cached = Math.min(clean(usage.cachedInputTokens), input);
  const written = Math.min(clean(usage.cacheWriteTokens), input - cached);
  const r = rateFor(price, input);
  const fresh = input - cached - written;
  return (fresh * r.inputPerMillion + cached * (r.cachedInputPerMillion ?? r.inputPerMillion) + written * (r.cacheWritePerMillion ?? r.inputPerMillion) + clean(usage.outputTokens) * r.outputPerMillion) / 1_000_000;
}

export const bundledPricesUpdatedAt: string = table.updatedAt;

const CHARS_PER_TOKEN = 4;
/** Anthropic's ceiling for one image (about 1.15 megapixels); other providers are in the same range. */
const TOKENS_PER_IMAGE = 1_600;

export const tokensForChars = (chars: number): number => Math.ceil(Math.max(0, chars) / CHARS_PER_TOKEN);

const jsonLength = (v: unknown): number => {
  if (typeof v === "string") return v.length;
  try {
    return JSON.stringify(v)?.length ?? 0;
  } catch {
    return 0;
  }
};

function partChars(p: ChatPart): number {
  switch (p.type) {
    case "text":
      return p.text.length;
    case "tool-call":
      return p.toolId.length + jsonLength(p.input);
    case "tool-result":
      return jsonLength(p.output);
    case "image":
      return 0;
  }
}

/**
 * Rough input size of a request (about four characters per token, a fixed size per image). Used where the
 * provider has not reported usage: the budget check before a call and calls that end without a finish.
 */
export function estimateInputTokens(req: Pick<GenerateRequest, "system" | "messages" | "tools" | "responseSchema">): number {
  let chars = req.system?.length ?? 0;
  let images = 0;
  for (const m of req.messages) {
    for (const p of m.parts) {
      chars += partChars(p);
      if (p.type === "image") images++;
    }
  }
  for (const t of req.tools ?? []) chars += t.id.length + t.description.length + jsonLength(t.inputSchema);
  if (req.responseSchema) chars += jsonLength(req.responseSchema);
  return tokensForChars(chars) + images * TOKENS_PER_IMAGE;
}

/** Usage with a price applied; `costUsd` 0 when the price is unknown. */
export function priced(price: ModelPrice | undefined, t: BillableTokens): Usage {
  const inputTokens = Math.round(clean(t.inputTokens));
  const outputTokens = Math.round(clean(t.outputTokens));
  const cachedInputTokens = Math.min(Math.round(clean(t.cachedInputTokens)), inputTokens);
  return { inputTokens, outputTokens, cachedInputTokens, costUsd: price ? costUsd(price, t) : 0 };
}
