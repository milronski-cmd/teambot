import { createRequire } from "node:module";
import type { Db } from "@teambot/store";

export const toBlob = (v: ArrayLike<number>): Uint8Array => new Uint8Array(Float32Array.from(v).buffer);

export function fromBlob(b: Uint8Array): Float32Array {
  const copy = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  return new Float32Array(copy as ArrayBuffer);
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

export type VectorMode = "auto" | "js" | { extensionPath: string };

/**
 * Loads the sqlite-vec extension when available so cosine distance runs inside SQLite; otherwise
 * similarity is computed in JS over the stored Float32 blobs. Both paths read the same table.
 */
export function initVectorBackend(db: Db, mode: VectorMode): "sqlite-vec" | "js" {
  if (mode === "js") return "js";
  if (hasVec(db)) return "sqlite-vec";
  try {
    const path = typeof mode === "object" ? mode.extensionPath : (createRequire(import.meta.url)("sqlite-vec") as { getLoadablePath(): string }).getLoadablePath();
    db.raw.loadExtension(path);
    return hasVec(db) ? "sqlite-vec" : "js";
  } catch {
    return "js";
  }
}

function hasVec(db: Db): boolean {
  try {
    db.get("SELECT vec_version() AS v");
    return true;
  } catch {
    return false;
  }
}
