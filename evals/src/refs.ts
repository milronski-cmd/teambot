export interface RefContext {
  vars: Record<string, unknown>;
  agentIds: Record<string, string>;
  now: () => Date;
}

export function getPath(root: unknown, path: string[]): unknown {
  let cur = root;
  for (const key of path) {
    if (cur === null || cur === undefined) return undefined;
    if (Array.isArray(cur) && /^\d+$/.test(key)) cur = cur[Number(key)];
    else if (typeof cur === "object") cur = (cur as Record<string, unknown>)[key];
    else return undefined;
  }
  return cur;
}

const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000 };

/**
 * References inside scenario data: "$name.path" (a value saved by a step's `as`), "@now", "@now-10d",
 * "@now+35d" (ISO timestamps relative to the run) and "@agent:<slug>" (the id of a fixture agent).
 */
export function resolveRefs(value: unknown, ctx: RefContext): unknown {
  if (typeof value === "string") {
    if (value.startsWith("$") && value.length > 1) {
      const [name, ...path] = value.slice(1).split(".");
      return getPath(ctx.vars[name!], path);
    }
    const now = /^@now(?:([+-])(\d+)([dhm]))?$/.exec(value);
    if (now) {
      const offset = now[1] ? (now[1] === "-" ? -1 : 1) * Number(now[2]) * UNIT_MS[now[3]!]! : 0;
      return new Date(ctx.now().getTime() + offset).toISOString();
    }
    if (value.startsWith("@agent:")) return ctx.agentIds[value.slice(7)] ?? `agt_${value.slice(7).replaceAll("-", "_")}`;
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => resolveRefs(v, ctx));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveRefs(v, ctx)]));
  }
  return value;
}
