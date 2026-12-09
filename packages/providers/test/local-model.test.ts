import { describe, expect, test } from "vitest";
import type { RoutingPolicy } from "@teambot/contracts";
import { createModelGateway, createTransformersEmbedder, DEFAULT_EMBEDDING_MODEL, type LoadContext } from "../src/index.ts";
import type { Extractor } from "../src/embeddings.ts";

const MODEL = DEFAULT_EMBEDDING_MODEL.slice("transformers:".length);
const routing = (roles: RoutingPolicy["roles"] = {}): RoutingPolicy => ({ roles });
const extractor: Extractor = async (texts) => ({ tolist: () => texts.map(() => [1, 0]) });

/** A model cache and a download the test finishes, fails or watches being aborted. */
function fakeHub() {
  const hub = {
    onDisk: false,
    loads: 0,
    ctx: undefined as LoadContext | undefined,
    finish: () => {},
    fail: (_err: Error) => {},
    load(_id: string, ctx: LoadContext): Promise<Extractor> {
      hub.loads++;
      hub.ctx = ctx;
      if (hub.onDisk) return Promise.resolve(extractor);
      return new Promise<Extractor>((resolve, reject) => {
        hub.finish = () => {
          hub.onDisk = true;
          resolve(extractor);
        };
        hub.fail = reject;
        ctx.signal.addEventListener("abort", () => reject(ctx.signal.reason));
      });
    },
  };
  return hub;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("downloading the local embedding model", () => {
  test("off and missing: embed fails at once and nothing is loaded or downloaded", async () => {
    const hub = fakeHub();
    const embedder = createTransformersEmbedder({ allowDownload: () => false, load: hub.load, isPresent: () => hub.onDisk });
    await expect(embedder.embed(MODEL, ["x"], "query")).rejects.toMatchObject({ reason: "download-off" });
    expect(hub.loads).toBe(0);
    expect(embedder.info?.(MODEL)).toEqual({ state: "missing", downloadAllowed: false });
  });

  test("off, a model already on disk is still used", async () => {
    const hub = fakeHub();
    hub.onDisk = true;
    const embedder = createTransformersEmbedder({ allowDownload: false, load: hub.load, isPresent: () => hub.onDisk });
    expect(await embedder.embed(MODEL, ["x"], "query")).toEqual([[1, 0]]);
    expect(embedder.info?.(MODEL)).toEqual({ state: "present", downloadAllowed: false });
  });

  test("the setting is read on every use: turned on, the download runs in the background and never blocks embed", async () => {
    const hub = fakeHub();
    let allowed = false;
    const embedder = createTransformersEmbedder({ allowDownload: () => allowed, load: hub.load, isPresent: () => hub.onDisk });
    await expect(embedder.embed(MODEL, ["x"], "query")).rejects.toMatchObject({ reason: "download-off" });
    allowed = true;
    await expect(embedder.embed(MODEL, ["x"], "query")).rejects.toMatchObject({ reason: "downloading" });
    await expect(embedder.embed(MODEL, ["y"], "query")).rejects.toMatchObject({ reason: "downloading" });
    expect(hub.loads).toBe(1);
    hub.ctx!.onProgress(0.25);
    expect(embedder.info?.(MODEL)).toEqual({ state: "downloading", progress: 0.25, downloadAllowed: true });
    expect(embedder.state(MODEL)).toBe("downloading");
    hub.finish();
    await tick();
    expect(embedder.info?.(MODEL)).toEqual({ state: "present", downloadAllowed: true });
    expect(await embedder.embed(MODEL, ["x"], "query")).toEqual([[1, 0]]);
    expect(hub.loads).toBe(1);
  });

  test("a failed download is reported, not retried on every call, and retried at once when forced", async () => {
    const hub = fakeHub();
    const embedder = createTransformersEmbedder({ allowDownload: true, load: hub.load, isPresent: () => hub.onDisk });
    const done = embedder.prepare!(MODEL);
    hub.fail(new Error("getaddrinfo ENOTFOUND huggingface.co"));
    await done;
    expect(embedder.info?.(MODEL)).toEqual({ state: "failed", error: "getaddrinfo ENOTFOUND huggingface.co", downloadAllowed: true });
    await expect(embedder.embed(MODEL, ["x"], "query")).rejects.toThrow("ENOTFOUND");
    expect(hub.loads).toBe(1);
    void embedder.prepare!(MODEL, { force: true });
    expect(hub.loads).toBe(2);
    expect(embedder.info?.(MODEL).state).toBe("downloading");
  });

  test("switched off mid-download: the download is aborted and the model is missing again, not failed", async () => {
    const hub = fakeHub();
    let allowed = true;
    const embedder = createTransformersEmbedder({ allowDownload: () => allowed, load: hub.load, isPresent: () => hub.onDisk });
    const done = embedder.prepare!(MODEL);
    allowed = false;
    embedder.cancelDownloads!();
    await done;
    expect(hub.ctx!.signal.aborted).toBe(true);
    expect(embedder.info?.(MODEL)).toEqual({ state: "missing", downloadAllowed: false });
    await expect(embedder.embed(MODEL, ["x"], "query")).rejects.toMatchObject({ reason: "download-off" });
  });
});

describe("ModelGateway.localEmbedding", () => {
  const setup = (opts: { allowed?: boolean; roles?: RoutingPolicy["roles"] } = {}) => {
    const hub = fakeHub();
    const state = { allowed: opts.allowed ?? false };
    const localEmbedder = createTransformersEmbedder({ allowDownload: () => state.allowed, load: hub.load, isPresent: () => hub.onDisk });
    const gw = createModelGateway({ getRouting: () => routing(opts.roles), localEmbedder });
    return { hub, state, gw };
  };

  test("status names the model, the source and the size, and whether downloading is allowed", async () => {
    const { gw } = setup();
    expect(await gw.localEmbedding.status()).toEqual({ model: DEFAULT_EMBEDDING_MODEL, inUse: true, allowDownload: false, state: "missing", source: "huggingface.co", sizeMb: 130 });
  });

  test("download() is refused while downloading is off; allowed, it starts in the background", async () => {
    const { gw, state, hub } = setup();
    await expect(gw.localEmbedding.download()).rejects.toMatchObject({ code: "download-off", status: 409 });
    expect(hub.loads).toBe(0);
    state.allowed = true;
    expect(await gw.localEmbedding.download()).toMatchObject({ state: "downloading", allowDownload: true });
    hub.finish();
    await tick();
    expect((await gw.localEmbedding.status()).state).toBe("present");
  });

  test("apply(): on starts the missing model's download, off aborts it", async () => {
    const { gw, state, hub } = setup();
    await gw.localEmbedding.apply();
    expect(hub.loads).toBe(0);
    state.allowed = true;
    await gw.localEmbedding.apply();
    expect(hub.loads).toBe(1);
    expect((await gw.status()).find((s) => s.id === "transformers")).toMatchObject({ state: "not-installed", detail: `${MODEL}: downloading from huggingface.co` });
    state.allowed = false;
    await gw.localEmbedding.apply();
    await tick();
    expect(hub.ctx!.signal.aborted).toBe(true);
    expect((await gw.localEmbedding.status()).state).toBe("missing");
  });

  test("with the embedding role on another model, the local model is not in use and apply() downloads nothing", async () => {
    const { gw, hub } = setup({ allowed: true, roles: { embedding: { primary: "ollama:nomic-embed-text", fallback: [], pauseInsteadOfWeakerFallback: false } } });
    expect(await gw.localEmbedding.status()).toMatchObject({ model: DEFAULT_EMBEDDING_MODEL, inUse: false });
    await gw.localEmbedding.apply();
    expect(hub.loads).toBe(0);
  });

  test("a local model further down the embedding chain is the one reported", async () => {
    const { gw } = setup({ roles: { embedding: { primary: "ollama:nomic-embed-text", fallback: ["transformers:Xenova/bge-m3"], pauseInsteadOfWeakerFallback: false } } });
    const s = await gw.localEmbedding.status();
    expect(s).toMatchObject({ model: "transformers:Xenova/bge-m3", inUse: true });
    expect(s.sizeMb).toBeUndefined();
  });
});
