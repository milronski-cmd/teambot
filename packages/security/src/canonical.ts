import { createHash } from "node:crypto";

/** Deterministic JSON: object keys sorted, undefined members dropped. Used for hashing (audit chain, fingerprints). */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value)) ?? "null";
}

function normalize(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : normalize(v)));
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") return normalize((value as { toJSON(): unknown }).toJSON());
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = normalize(v);
  }
  return out;
}

export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
