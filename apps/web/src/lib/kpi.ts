import type { Goal, Kpi } from "@teambot/contracts";

/** 0..1 progress from baseline (or zero) to target, honouring direction; undefined when not measured yet. */
export function kpiProgress(k: Kpi): number | undefined {
  if (k.current === undefined) return undefined;
  const clamp = (n: number) => Math.max(0, Math.min(1, n));
  if (k.direction === "down") {
    const start = k.baseline ?? (k.current > k.target ? k.current : k.target * 2);
    if (start === k.target) return k.current <= k.target ? 1 : 0;
    return clamp((start - k.current) / (start - k.target));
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
