import { join } from "node:path";
import type { Clock, EmbedKind } from "@teambot/contracts";
import { teambotHome } from "@teambot/store";

/** Local embedding backend. The default runs ONNX models in-process through transformers.js. */
export interface LocalEmbedder {
  embed(modelId: string, texts: string[], kind: EmbedKind, signal?: AbortSignal): Promise<number[][]>;
  /** "loaded", "not-loaded" or "load-failed: <reason>", for status(). */
  state(modelId: string): string;
}

/** Feature-extraction pipeline as returned by transformers.js: mean-pooled, normalised vectors. */
export type Extractor = (texts: string[], opts: { pooling: "mean"; normalize: boolean }) => Promise<{ tolist(): unknown }>;

export interface TransformersEmbedderOptions {
  /** Model cache; default <TEAMBOT_HOME>/models (the composition root passes it). */
  cacheDir?: string;
  /** Download from the Hugging Face hub on first use (one-time). Default true; false = cache only. */
  allowDownload?: boolean;
  /** ONNX weight precision; q8 keeps multilingual-e5-small around 120 MB. */
  dtype?: "fp32" | "fp16" | "q8" | "q4";
  batchSize?: number;
  /** After a failed load, calls fail fast with the same error for this long before loading again. Default 60 s. */
  retryLoadAfterMs?: number;
  now?: Clock;
  /** Test seam: replaces the transformers.js pipeline loader. */
  load?: (modelId: string) => Promise<Extractor>;
}

async function loadWithTransformers(modelId: string, opts: TransformersEmbedderOptions): Promise<Extractor> {
  const tf = await import("@huggingface/transformers");
  const dir = opts.cacheDir ?? join(teambotHome(), "models");
  tf.env.cacheDir = dir;
  tf.env.localModelPath = dir;
  tf.env.allowRemoteModels = opts.allowDownload ?? true;
  const extractor = await tf.pipeline("feature-extraction", modelId, { dtype: opts.dtype ?? "q8" });
  return (texts, o) => extractor(texts, o) as Promise<{ tolist(): unknown }>;
}

/** E5 models are trained with "query: " / "passage: " prefixes; without them recall drops noticeably. */
export function prefixFor(modelId: string, kind: EmbedKind): string {
  return /(^|[/-])e5-/i.test(modelId) || /multilingual-e5/i.test(modelId) ? `${kind}: ` : "";
}

/**
 * Lazily loads one pipeline per model on first use. A failed load (offline, no cached model) is retried
 * after retryLoadAfterMs, so callers that embed often do not start a download attempt on every call.
 */
export function createTransformersEmbedder(opts: TransformersEmbedderOptions = {}): LocalEmbedder {
  const pipelines = new Map<string, Promise<Extractor>>();
  const states = new Map<string, string>();
  const failures = new Map<string, { at: number; error: unknown }>();
  const load = opts.load ?? ((id: string) => loadWithTransformers(id, opts));
  const batchSize = opts.batchSize ?? 32;
  const retryAfter = opts.retryLoadAfterMs ?? 60_000;
  const now = () => (opts.now ?? (() => new Date()))().getTime();

  const get = (modelId: string): Promise<Extractor> => {
    let p = pipelines.get(modelId);
    if (!p) {
      const failed = failures.get(modelId);
      if (failed && now() - failed.at < retryAfter) return Promise.reject(failed.error);
      p = load(modelId).then(
        (x) => {
          failures.delete(modelId);
          states.set(modelId, "loaded");
          return x;
        },
        (err: unknown) => {
          pipelines.delete(modelId);
          failures.set(modelId, { at: now(), error: err });
          states.set(modelId, `load-failed: ${err instanceof Error ? err.message : String(err)}`);
          throw err;
        },
      );
      pipelines.set(modelId, p);
    }
    return p;
  };

  return {
    async embed(modelId, texts, kind, signal) {
      signal?.throwIfAborted();
      const extractor = await get(modelId);
      const prefix = prefixFor(modelId, kind);
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += batchSize) {
        signal?.throwIfAborted();
        const batch = texts.slice(i, i + batchSize).map((t) => prefix + t);
        const tensor = await extractor(batch, { pooling: "mean", normalize: true });
        const rows = tensor.tolist();
        if (!Array.isArray(rows) || rows.length !== batch.length) throw new Error(`embedder returned ${Array.isArray(rows) ? rows.length : "no"} rows for ${batch.length} texts`);
        for (const row of rows) out.push((row as number[]).map(Number));
      }
      return out;
    },
    state(modelId) {
      return states.get(modelId) ?? "not-loaded";
    },
  };
}
