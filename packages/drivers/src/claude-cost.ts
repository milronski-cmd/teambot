// Adapted from OpenMausBot server/drivers/claude-cost-history.ts (Apache-2.0, Copyright Milind Soni and OpenMausBot
// contributors). The snapshots live in DriverState (Db) instead of a JSON file.
import { asNumber, asRecord } from "./shared.ts";
import type { CostSnapshot } from "./state.ts";

/** Token counts of one result, in the order of CostSnapshot.models. */
export interface ResultTokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** total_cost_usd and per-model modelUsage of a `result`; both cover the whole session, including what --resume restored. */
export function claudeCostSnapshot(total: unknown, modelUsage: unknown): CostSnapshot | undefined {
  const t = asNumber(total);
  if (t === undefined) return undefined;
  const count = (v: unknown) => asNumber(v) ?? 0;
  const models: CostSnapshot["models"] = {};
  for (const [model, raw] of Object.entries(asRecord(modelUsage))) {
    const u = asRecord(raw);
    models[model] = [count(u.inputTokens), count(u.cacheReadInputTokens), count(u.cacheCreationInputTokens), count(u.outputTokens)];
  }
  return { total: t, models };
}

/** A turn's cost from total_cost_usd, the process's running total: the growth since `previous`, or the whole figure
 * when the start is unknown or the total went down. */
export function turnCostFromRunningTotal(total: number, previous: number | undefined): number {
  if (previous === undefined || total < previous) return total;
  return Number((total - previous).toFixed(10));
}

/**
 * The running total a resumed session carried before this process's first result. On --resume the CLI restores the
 * cost of an earlier state, not always the latest one seen: the base is the newest earlier snapshot from which this
 * result's token growth equals the result's own tokens, else the newest snapshot contained in this one.
 */
export function restoredCostBase(earlier: readonly CostSnapshot[], current: CostSnapshot, tokens: ResultTokens): number {
  const turn = [tokens.input, tokens.cacheRead, tokens.cacheWrite, tokens.output];
  const nothing: CostSnapshot = { total: 0, models: {} };
  let exact: number | undefined;
  let inside = 0;
  for (const state of [nothing, ...earlier]) {
    const within = Object.entries(state.models).every(([model, counts]) => counts.every((n, i) => n <= (current.models[model]?.[i] ?? 0)));
    if (!within) continue;
    inside = state.total;
    const growth = Object.entries(current.models).map(([model, counts]) => counts.map((n, i) => n - (state.models[model]?.[i] ?? 0)));
    const isTurn = (counts: number[]) => counts.every((n, i) => n === turn[i]);
    const summed = turn.map((_, i) => growth.reduce((sum, counts) => sum + (counts[i] ?? 0), 0));
    if (growth.some(isTurn) || isTurn(summed)) exact = state.total;
  }
  return exact ?? inside;
}
