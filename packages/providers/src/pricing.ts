// Adapted from OpenMausBot server/prices.ts and server/model-prices.ts (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)
import type { Usage } from "@teambot/contracts";
import table from "./prices.json" with { type: "json" };
import type { ParsedModelRef } from "./model-ref.ts";

export interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
  cachedInputPerMillion?: number;
}

interface ListPrice extends ModelPrice {
  asOf?: string;
  source?: string;
  changes?: ReadonlyArray<ModelPrice & { from: string }>;
}

const BUNDLED: Readonly<Record<string, ListPrice>> = table.prices;

/** Price keys are lowercase model ids ("claude-opus-5"), or "<vendor>/<model>" for OpenRouter. */
export type PriceList = Record<string, ModelPrice>;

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
  if (override) return override;
  const entry = Object.hasOwn(BUNDLED, model) ? BUNDLED[model] : undefined;
  if (!entry) return undefined;
  const day = at.toISOString().slice(0, 10);
  const current = entry.changes?.filter((c) => c.from <= day).at(-1) ?? entry;
  return {
    inputPerMillion: current.inputPerMillion,
    outputPerMillion: current.outputPerMillion,
    ...(current.cachedInputPerMillion !== undefined ? { cachedInputPerMillion: current.cachedInputPerMillion } : {}),
  };
}

const clean = (v: number | undefined): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 0);

/** USD for one call. Cached input is billed at the cached rate (or the input rate when none is listed). */
export function costUsd(price: ModelPrice, usage: Pick<Usage, "inputTokens" | "outputTokens" | "cachedInputTokens">): number {
  const input = clean(usage.inputTokens);
  const cached = Math.min(clean(usage.cachedInputTokens), input);
  const cachedRate = price.cachedInputPerMillion ?? price.inputPerMillion;
  return ((input - cached) * price.inputPerMillion + cached * cachedRate + clean(usage.outputTokens) * price.outputPerMillion) / 1_000_000;
}

export const bundledPricesUpdatedAt: string = table.updatedAt;
