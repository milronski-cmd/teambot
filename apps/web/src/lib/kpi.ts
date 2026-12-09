import type { Goal, Kpi } from "@teambot/contracts";

/**
 * 0..1 progress from baseline to target, honouring direction; undefined when not measured yet. Without a baseline an
 * up-KPI counts from zero (current / target) and a down-KPI uses target / current, so 15 against a target of 12 shows
 * 80% instead of 0%.
 */
export function kpiProgress(k: Kpi): number | undefined {
  if (k.current === undefined) return undefined;
  const clamp = (n: number) => Math.max(0, Math.min(1, n));
  if (k.direction === "down") {
    if (k.current <= k.target) return 1;
    if (k.baseline === undefined) return k.target > 0 ? clamp(k.target / k.current) : 0;
    if (k.baseline <= k.target) return 0;
    return clamp((k.baseline - k.current) / (k.baseline - k.target));
  }
  const start = k.baseline ?? 0;
  if (k.target === start) return k.current >= k.target ? 1 : 0;
  return clamp((k.current - start) / (k.target - start));
}

export function goalProgress(g: Goal): number | undefined {
  const values = g.kpis.map(kpiProgress).filter((v): v is number => v !== undefined);
  if (!values.length) return undefined;
  return values.reduce((a, b) => a + b, 0) / values.length;
}
