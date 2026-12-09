import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Clock, EmbedKind, LocalEmbeddingState } from "@teambot/contracts";
import { teambotHome } from "@teambot/store";

/** Where transformers.js downloads models from (its default remote host). */
export const MODEL_HUB_HOST = "huggingface.co";

/** Download state of one local model, for the dashboard. */
export interface LocalModelInfo {
  state: LocalEmbeddingState;
  /** 0..1 while downloading, once the size is known. */
  progress?: number;
  error?: string;
  downloadAllowed: boolean;
}

/** Local embedding backend. The default runs ONNX models in-process through transformers.js. */
export interface LocalEmbedder {
  embed(modelId: string, texts: string[], kind: EmbedKind, signal?: AbortSignal): Promise<number[][]>;
  /** "loaded", "not-loaded", "downloading", "not-downloaded" or "load-failed: <reason>", for status(). */
  state(modelId: string): string;
  /** Embedders with a download step: whether the model is on disk, downloading or failed. */
  info?(modelId: string): LocalModelInfo;
  /** Loads the model in the background, downloading it when allowed and missing. force: retry right after a failure. */
  prepare?(modelId: string, opts?: { force?: boolean }): Promise<void>;
  /** Aborts running downloads (downloading was switched off). */
  cancelDownloads?(): void;
}

/** Feature-extraction pipeline as returned by transformers.js: mean-pooled, normalised vectors. */
export type Extractor = (texts: string[], opts: { pooling: "mean"; normalize: boolean }) => Promise<{ tolist(): unknown }>;

export interface LoadContext {
  /** Aborted when downloading is switched off. */
  signal: AbortSignal;
  /** Download progress, 0..1. */
  onProgress(fraction: number): void;
}

/** Thrown at once, without loading anything, when the model is not on disk and cannot be used now. */
export class LocalModelUnavailableError extends Error {
  readonly reason: "download-off" | "downloading";
  constructor(modelId: string, reason: "download-off" | "downloading") {
    super(reason === "download-off" ? `${modelId} is not downloaded and downloading it is off in Settings` : `${modelId} is still downloading`);
    this.name = "LocalModelUnavailableError";
    this.reason = reason;
  }
}

export interface TransformersEmbedderOptions {
  /** Model cache; default <TEAMBOT_HOME>/models (the composition root passes it). */
  cacheDir?: string;
  /**
   * May a missing model be downloaded from the Hugging Face hub (once)? Read on every use, so a settings change
   * applies without a restart. Default true; false = only a model already in cacheDir is used, and no request leaves.
   */
  allowDownload?: boolean | (() => boolean);
  /** ONNX weight precision; q8 keeps multilingual-e5-small around 130 MB with its tokenizer. */
  dtype?: "fp32" | "fp16" | "q8" | "q4";
  batchSize?: number;
  /** After a failed load, calls fail fast with the same error for this long before loading again. Default 60 s. */
  retryLoadAfterMs?: number;
  now?: Clock;
  /** Test seam: replaces the transformers.js pipeline loader, and with it the cache: the model counts as present. */
  load?: (modelId: string, ctx: LoadContext) => Promise<Extractor>;
  /** Test seam: whether the model files are in the cache. */
  isPresent?: (modelId: string) => boolean;
}

const WEIGHT_SUFFIX: Record<NonNullable<TransformersEmbedderOptions["dtype"]>, string> = { fp32: "", fp16: "_fp16", q8: "_quantized", q4: "_q4" };

async function loadWithTransformers(modelId: string, opts: { cacheDir: string; dtype: NonNullable<TransformersEmbedderOptions["dtype"]>; allowed: () => boolean }, ctx: LoadContext): Promise<Extractor> {
  const tf = await import("@huggingface/transformers");
  tf.env.cacheDir = opts.cacheDir;
  tf.env.localModelPath = opts.cacheDir;
  tf.env.allowRemoteModels = opts.allowed();
  // Every remote request goes through here: refused while downloading is off, aborted when it is switched off.
  tf.env.fetch = (input: string | URL, init?: RequestInit) => {
    if (!opts.allowed()) return Promise.reject(new Error(`downloading ${modelId} is off in Settings`));
    return globalThis.fetch(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, ctx.signal]) : ctx.signal });
  };
  const extractor = await tf.pipeline("feature-extraction", modelId, {
    dtype: opts.dtype,
    progress_callback: (p: { status: string; loaded?: number; total?: number }) => {
      if (p.status === "progress_total" && p.total) ctx.onProgress(Math.min(1, (p.loaded ?? 0) / p.total));
    },
  });
  return (texts, o) => extractor(texts, o) as Promise<{ tolist(): unknown }>;
}

/** E5 models are trained with "query: " / "passage: " prefixes; without them recall drops noticeably. */
export function prefixFor(modelId: string, kind: EmbedKind): string {
  return /(^|[/-])e5-/i.test(modelId) || /multilingual-e5/i.test(modelId) ? `${kind}: ` : "";
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * Lazily loads one pipeline per model on first use. A model that is not on disk is never waited for: embed() fails
 * at once (callers fall back to keywords) and, when downloading is allowed, the download runs in the background.
 * A failed load (offline) is retried after retryLoadAfterMs, so frequent callers do not start a download every call.
 */
export function createTransformersEmbedder(opts: TransformersEmbedderOptions = {}): LocalEmbedder {
  const pipelines = new Map<string, Promise<Extractor>>();
  const states = new Map<string, string>();
  const failures = new Map<string, { at: number; error: unknown }>();
  const downloads = new Map<string, { ctl: AbortController; progress?: number }>();
  const cacheDir = opts.cacheDir ?? join(teambotHome(), "models");
  const dtype = opts.dtype ?? "q8";
  const allowed = (): boolean => (typeof opts.allowDownload === "function" ? opts.allowDownload() : (opts.allowDownload ?? true));
  const load = opts.load ?? ((id: string, ctx: LoadContext) => loadWithTransformers(id, { cacheDir, dtype, allowed }, ctx));
  const onDisk = (id: string) => ["config.json", "tokenizer.json", join("onnx", `model${WEIGHT_SUFFIX[dtype]}.onnx`)].every((f) => existsSync(join(cacheDir, id, f)));
  const present = opts.isPresent ?? (opts.load ? () => true : onDisk);
  const batchSize = opts.batchSize ?? 32;
  const retryAfter = opts.retryLoadAfterMs ?? 60_000;
  const now = () => (opts.now ?? (() => new Date()))().getTime();
  const recentFailure = (modelId: string) => {
    const failed = failures.get(modelId);
    return failed && now() - failed.at < retryAfter ? failed : undefined;
  };

  const get = (modelId: string): Promise<Extractor> => {
    const running = pipelines.get(modelId);
    if (running) return running;
    const failed = recentFailure(modelId);
    if (failed) return Promise.reject(failed.error);
    const ctl = new AbortController();
    if (!present(modelId)) downloads.set(modelId, { ctl });
    const p = load(modelId, {
      signal: ctl.signal,
      onProgress: (fraction) => {
        const d = downloads.get(modelId);
        if (d?.ctl === ctl) d.progress = fraction;
      },
    })
      .then(
        (x) => {
          failures.delete(modelId);
          states.set(modelId, "loaded");
          return x;
        },
        (err: unknown) => {
          pipelines.delete(modelId);
          // Switched off mid-download: the model is simply missing again, not broken.
          if (ctl.signal.aborted) states.delete(modelId);
          else {
            failures.set(modelId, { at: now(), error: err });
            states.set(modelId, `load-failed: ${messageOf(err)}`);
          }
          throw err;
        },
      )
      .finally(() => {
        if (downloads.get(modelId)?.ctl === ctl) downloads.delete(modelId);
      });
    pipelines.set(modelId, p);
    return p;
  };

  const prepare = async (modelId: string, o: { force?: boolean } = {}): Promise<void> => {
    if (o.force && !pipelines.has(modelId)) failures.delete(modelId);
    if (!present(modelId) && !allowed()) return;
    await get(modelId).then(
      () => undefined,
      () => undefined,
    );
  };

  /** The pipeline when the model is on disk (or loaded); otherwise fails at once and maybe starts the download. */
  const ready = (modelId: string): Promise<Extractor> => {
    if (downloads.has(modelId)) return Promise.reject(new LocalModelUnavailableError(modelId, "downloading"));
    if (pipelines.has(modelId) || present(modelId)) return get(modelId);
    if (!allowed()) return Promise.reject(new LocalModelUnavailableError(modelId, "download-off"));
    const failed = recentFailure(modelId);
    if (failed) return Promise.reject(failed.error);
    void prepare(modelId);
    return Promise.reject(new LocalModelUnavailableError(modelId, "downloading"));
  };

  return {
    async embed(modelId, texts, kind, signal) {
      signal?.throwIfAborted();
      const extractor = await ready(modelId);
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
      const s = states.get(modelId);
      if (s) return s;
      if (downloads.has(modelId)) return "downloading";
      return present(modelId) ? "not-loaded" : "not-downloaded";
    },
    info(modelId) {
      const downloadAllowed = allowed();
      const d = downloads.get(modelId);
      if (d) return { state: "downloading", ...(d.progress !== undefined ? { progress: d.progress } : {}), downloadAllowed };
      const failed = failures.get(modelId);
      if (failed) return { state: "failed", error: messageOf(failed.error), downloadAllowed };
      return { state: states.get(modelId) === "loaded" || present(modelId) ? "present" : "missing", downloadAllowed };
    },
    prepare,
    cancelDownloads() {
      for (const d of downloads.values()) d.ctl.abort(new Error("downloading was switched off"));
    },
  };
}
