import type { AgentDefinition } from "@teambot/contracts";

export interface OrgPosition {
  id: string;
  x: number;
  y: number;
  depth: number;
}

/**
 * Tidy top-down tree layout by `reportsTo`: each leaf gets one column, a manager sits centred over its reports.
 * Agents whose manager is missing (or who are part of a cycle) become roots, chief of staff first.
 */
export function orgLayout(agents: Pick<AgentDefinition, "id" | "reportsTo" | "isChiefOfStaff" | "name">[], opts: { colWidth?: number; rowHeight?: number } = {}): {
  positions: Map<string, OrgPosition>;
  edges: { source: string; target: string }[];
} {
  const colWidth = opts.colWidth ?? 240;
  const rowHeight = opts.rowHeight ?? 150;
  const ids = new Set(agents.map((a) => a.id));
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  const order = [...agents].sort((a, b) => Number(b.isChiefOfStaff) - Number(a.isChiefOfStaff) || a.name.localeCompare(b.name));
  for (const a of order) {
    if (a.reportsTo && ids.has(a.reportsTo) && a.reportsTo !== a.id) {
      const list = children.get(a.reportsTo) ?? [];
      list.push(a.id);
      children.set(a.reportsTo, list);
    } else roots.push(a.id);
  }
  const positions = new Map<string, OrgPosition>();
  const edges: { source: string; target: string }[] = [];
  let column = 0;
  const visit = (id: string, depth: number, path: Set<string>): number => {
    const kids = (children.get(id) ?? []).filter((k) => !path.has(k) && !positions.has(k));
    let x: number;
    if (!kids.length) {
      x = column * colWidth;
      column++;
    } else {
      const next = new Set(path).add(id);
      const xs = kids.map((k) => {
        edges.push({ source: id, target: k });
        return visit(k, depth + 1, next);
      });
      x = (xs[0]! + xs[xs.length - 1]!) / 2;
    }
    positions.set(id, { id, x, y: depth * rowHeight, depth });
    return x;
  };
  for (const r of roots) visit(r, 0, new Set());
  for (const a of order) if (!positions.has(a.id)) visit(a.id, 0, new Set());
  return { positions, edges };
}
