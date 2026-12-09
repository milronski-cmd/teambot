import { z } from "zod";

export type InputCheck = (input: Record<string, unknown>) => { ok: true } | { ok: false; error: string };

export interface CompiledInputSchema {
  /** Undefined when the schema uses something the converter cannot express; such tools are not checked here. */
  check?: InputCheck;
  unsupported?: string;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const SCHEMA_LISTS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const SCHEMA_ONE = new Set(["items", "additionalProperties", "not", "if", "then", "else", "contains", "propertyNames", "additionalItems", "unevaluatedProperties", "unevaluatedItems"]);
/** Annotations only (JSON Schema 2020-12 treats "format" as an annotation by default); they must not reject input. */
const DROP = new Set(["format", "$schema", "$id", "examples", "default", "title", "description", "deprecated", "readOnly", "writeOnly", "$comment"]);

/** Rewrites draft-4/7 forms (definitions, tuple items) to 2020-12 and drops annotations, without touching data keys. */
function normalize(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(normalize);
  if (!isObject(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) {
    if (DROP.has(k)) continue;
    if (k === "$ref" && typeof v === "string") out.$ref = v.replace(/^#\/definitions\//, "#/$defs/");
    else if (SCHEMA_MAPS.has(k) && isObject(v)) {
      const key = k === "definitions" ? "$defs" : k;
      out[key] = { ...(isObject(out[key]) ? out[key] : {}), ...Object.fromEntries(Object.entries(v).map(([name, s]) => [name, normalize(s)])) };
    } else if (SCHEMA_LISTS.has(k) && Array.isArray(v)) out[k] = v.map(normalize);
    else if (SCHEMA_ONE.has(k)) out[k] = normalize(v);
    else out[k] = v;
  }
  if (Array.isArray(out.items)) {
    out.prefixItems = out.items;
    if (out.additionalItems !== undefined) out.items = out.additionalItems;
    else delete out.items;
    delete out.additionalItems;
  }
  return out;
}

const describe = (issues: readonly z.core.$ZodIssue[]): string =>
  issues
    .slice(0, 8)
    .map((i) => `${i.path.length ? i.path.join(".") : "input"}: ${i.message}`)
    .join("; ")
    .slice(0, 600);

/**
 * Turns a tool's JSON Schema into a validator. Validation only: the handler still receives the input as sent
 * (no defaults filled in, no coercion). Schemas the converter cannot express are reported as unsupported, so the
 * tool keeps working and its handler stays responsible for checking its input.
 */
export function compileInputSchema(schema: Record<string, unknown>): CompiledInputSchema {
  const normalized = normalize(schema);
  if (!isObject(normalized) || Object.keys(normalized).length === 0) return {};
  let zod: z.ZodType;
  try {
    zod = z.fromJSONSchema(normalized as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (err) {
    return { unsupported: err instanceof Error ? err.message : String(err) };
  }
  return {
    check(input) {
      const res = zod.safeParse(input);
      return res.success ? { ok: true } : { ok: false, error: describe(res.error.issues) };
    },
  };
}
