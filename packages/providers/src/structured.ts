import { z } from "zod";
import { InvalidRequestError, StructuredOutputError } from "./errors.ts";

/** Checks a parsed value against the request's JSON Schema; returns the violations ("path: message"). */
export type SchemaCheck = (value: unknown) => string[];

const compiled = new WeakMap<object, SchemaCheck>();

/**
 * Compiles a responseSchema once (zod's JSON Schema reader). A schema that uses keywords it cannot check
 * (not, if/then/else, ...) is refused before any model is called: output that cannot be validated is not accepted.
 */
export function compileResponseSchema(schema: Record<string, unknown>): SchemaCheck {
  const hit = compiled.get(schema);
  if (hit) return hit;
  let zs: z.ZodType;
  try {
    zs = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
  } catch (err) {
    throw new InvalidRequestError(`responseSchema cannot be validated: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
  const check: SchemaCheck = (value) => {
    const r = zs.safeParse(value);
    return r.success ? [] : r.error.issues.map((i) => `${i.path.length > 0 ? i.path.join(".") : "(root)"}: ${i.message}`);
  };
  compiled.set(schema, check);
  return check;
}

/** Strips Markdown code fences some models put around JSON despite structured-output mode. */
export function parseJsonText(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  const body = fenced?.[1] ?? trimmed;
  try {
    return JSON.parse(body);
  } catch (err) {
    throw new StructuredOutputError(text, { cause: err });
  }
}
