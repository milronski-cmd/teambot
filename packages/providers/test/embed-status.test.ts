import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { teambotHome } from "@teambot/store";
import { createModelGateway, createTransformersEmbedder, DEFAULT_EMBEDDING_MODEL, ModelUnavailableError, type ExecutableModelRef } from "../src/index.ts";
import { prefixFor } from "../src/embeddings.ts";
import { KEYS, apiError, fakeEmbedder, gatewayWith, mockEmbedding, scripted, textParts, user, vaultOf } from "./helpers.ts";

describe("embed", () => {
  test("defaults to the local multilingual model", async () => {
    const local = fakeEmbedder(4);
    const gw = createModelGateway({ getRouting: () => ({ roles: {} }), localEmbedder: local });
    const { vectors, model } = await gw.embed(["hallo", "hello"]);
    expect(model).toBe(DEFAULT_EMBEDDING_MODEL);
    expect(vectors).toHaveLength(2);
    expect(vectors[0]).toHaveLength(4);
    expect(local.calls).toEqual([{ modelId: "Xenova/multilingual-e5-small", texts: ["hallo", "hello"], kind: "query" }]);
    expect((await gw.embed(["x"], { kind: "passage" })).model).toBe(DEFAULT_EMBEDDING_MODEL);
    expect(local.calls.at(-1)?.kind).toBe("passage");
    expect(await gw.resolve("embedding")).toBe(DEFAULT_EMBEDDING_MODEL);
  });

  test("nothing to embed makes no call", async () => {
    const local = fakeEmbedder();
    const gw = createModelGateway({ getRouting: () => ({ roles: {} }), localEmbedder: local });
    expect(await gw.embed([])).toEqual({ vectors: [], model: DEFAULT_EMBEDDING_MODEL });
    expect(local.calls).toHaveLength(0);
  });

  test("a failing local model falls back only to an explicitly configured provider endpoint", async () => {
    const local = fakeEmbedder();
    local.fail = new Error("model download failed");
    const used: string[] = [];
    const gw = createModelGateway({
      getRouting: () => ({ roles: { embedding: { primary: DEFAULT_EMBEDDING_MODEL, fallback: ["openai:text-embedding-3-small"], pauseInsteadOfWeakerFallback: false } } }),
      getSecret: vaultOf(KEYS),
      localEmbedder: local,
      embeddingModel: (p: ExecutableModelRef) => {
        used.push(p.ref);
        return mockEmbedding(p.ref, 3);
      },
    });
    const r = await gw.embed(["a", "b"]);
    expect(r.model).toBe("openai:text-embedding-3-small");
    expect(r.vectors).toEqual([[0.5, 0.5, 0.5], [0.5, 0.5, 0.5]]);
    expect(used).toEqual(["openai:text-embedding-3-small"]);
  });

  test("without a configured fallback a local failure is reported, not routed to a paid API", async () => {
    const local = fakeEmbedder();
    local.fail = new Error("offline");
    let paidCalls = 0;
    const gw = createModelGateway({
      getRouting: () => ({ roles: { act: { primary: "openai:gpt-5.4", fallback: [], pauseInsteadOfWeakerFallback: false } } }),
      getSecret: vaultOf(KEYS),
      localEmbedder: local,
      embeddingModel: (p) => {
        paidCalls++;
        return mockEmbedding(p.ref);
      },
    });
    await expect(gw.embed(["a"])).rejects.toBeInstanceOf(ModelUnavailableError);
    expect(paidCalls).toBe(0);
  });

  test("an Ollama embedding model works without a key", async () => {
    const gw = createModelGateway({
      getRouting: () => ({ roles: { embedding: { primary: "ollama:nomic-embed-text", fallback: [], pauseInsteadOfWeakerFallback: false } } }),
      localEmbedder: fakeEmbedder(),
      embeddingModel: (p) => mockEmbedding(p.ref, 2),
    });
    expect(await gw.embed(["x"])).toEqual({ vectors: [[0.5, 0.5]], model: "ollama:nomic-embed-text" });
  });
});

describe("transformers embedder", () => {
  test("loads lazily once, adds E5 prefixes and batches", async () => {
    let loads = 0;
    const batches: string[][] = [];
    const embedder = createTransformersEmbedder({
      batchSize: 2,
      load: async () => {
        loads++;
        return async (texts) => {
          batches.push(texts);
          return { tolist: () => texts.map(() => [1, 0]) };
        };
      },
    });
    expect(embedder.state("Xenova/multilingual-e5-small")).toBe("not-loaded");
    const v = await embedder.embed("Xenova/multilingual-e5-small", ["a", "b", "c"], "passage");
    await embedder.embed("Xenova/multilingual-e5-small", ["d"], "query");
    expect(v).toEqual([[1, 0], [1, 0], [1, 0]]);
    expect(loads).toBe(1);
    expect(batches).toEqual([["passage: a", "passage: b"], ["passage: c"], ["query: d"]]);
    expect(embedder.state("Xenova/multilingual-e5-small")).toBe("loaded");
  });

  test("a failed load is reported and retried on the next call", async () => {
    let attempt = 0;
    const embedder = createTransformersEmbedder({
      retryLoadAfterMs: 0,
      load: async () => {
        if (attempt++ === 0) throw new Error("no network");
        return async (texts) => ({ tolist: () => texts.map(() => [0.1]) });
      },
    });
    await expect(embedder.embed("Xenova/bge-m3", ["x"], "query")).rejects.toThrow("no network");
    expect(embedder.state("Xenova/bge-m3")).toBe("load-failed: no network");
    expect(await embedder.embed("Xenova/bge-m3", ["x"], "query")).toEqual([[0.1]]);
  });

  test("after a failed load, calls fail fast instead of loading (downloading) again on every call", async () => {
    let loads = 0;
    const embedder = createTransformersEmbedder({
      load: async () => {
        loads++;
        throw new Error("offline");
      },
    });
    await expect(embedder.embed("Xenova/multilingual-e5-small", ["x"], "query")).rejects.toThrow("offline");
    await expect(embedder.embed("Xenova/multilingual-e5-small", ["y"], "query")).rejects.toThrow("offline");
    expect(loads).toBe(1);
  });

  test("prefixes only for E5 models", () => {
    expect(prefixFor("Xenova/multilingual-e5-small", "query")).toBe("query: ");
    expect(prefixFor("intfloat/e5-base-v2", "passage")).toBe("passage: ");
    expect(prefixFor("Xenova/bge-m3", "query")).toBe("");
  });

  const cached = join(teambotHome(), "models", "Xenova", "multilingual-e5-small");
  test.skipIf(!existsSync(cached))("live: multilingual-e5-small from the local cache matches Dutch and English", async () => {
    const embedder = createTransformersEmbedder({ allowDownload: false });
    const [nl, en, other] = await embedder.embed("Xenova/multilingual-e5-small", ["Hoe laat gaat de winkel open?", "What time does the shop open?", "De kat slaapt op de bank."], "query");
    const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);
    expect(cos(nl!, en!)).toBeGreaterThan(cos(nl!, other!));
  }, 60_000);
});

describe("status", () => {
  test("reports configured providers: key, local reachability, rate-limit windows and benches", async () => {
    const sonnet = scripted("anthropic:claude-sonnet-5", [textParts("ok")], {
      "anthropic-ratelimit-requests-limit": "50",
      "anthropic-ratelimit-requests-remaining": "40",
    });
    const gpt = scripted("openai:gpt-5.4", [apiError(429, { "retry-after": "60" })]);
    const probes: string[] = [];
    const { gw } = gatewayWith(
      { "anthropic:claude-sonnet-5": sonnet, "openai:gpt-5.4": gpt },
      {
        roles: {
          act: { primary: "anthropic:claude-sonnet-5", fallback: [], pauseInsteadOfWeakerFallback: false },
          cheap: { primary: "openai:gpt-5.4", fallback: ["ollama:qwen3"], pauseInsteadOfWeakerFallback: false },
          critic: { primary: "google:gemini-2.5-pro", fallback: ["cli:codex"], pauseInsteadOfWeakerFallback: false },
        },
      },
      {
        getProviders: () => ({ lmstudio: { enabled: false } }),
        fetch: (async (url: string | URL | Request) => {
          probes.push(String(url));
          return new Response("{}", { status: String(url).includes("11434") ? 200 : 500 });
        }) as typeof fetch,
      },
    );
    await gw.generate({ messages: [user("x")] });
    await gw.generate({ role: "cheap", messages: [user("x")] }).catch(() => undefined);

    const byId = Object.fromEntries((await gw.status()).map((s) => [s.id, s]));
    expect(Object.keys(byId).sort()).toEqual(["anthropic", "google", "lmstudio", "ollama", "openai", "transformers"]);
    expect(byId.anthropic).toMatchObject({ kind: "api", available: true, state: "ok", usageWindows: [{ name: "requests", usedFraction: 0.2 }] });
    expect(byId.openai).toMatchObject({ available: false, state: "benched", detail: "openai:gpt-5.4: rate-limit" });
    expect(Date.parse(byId.openai!.benchedUntil!)).toBeGreaterThan(Date.now());
    expect(byId.google).toMatchObject({ available: false, state: "no-key" });
    expect(byId.ollama).toMatchObject({ kind: "local", available: true, state: "ok" });
    expect(byId.lmstudio).toMatchObject({ available: false, state: "disabled" });
    expect(byId.transformers).toMatchObject({ kind: "local", available: true, state: "ok" });
    // anthropic answered a real call with this key, so it is not checked again; only the local endpoint is probed
    expect(probes).toEqual(["http://127.0.0.1:11434/v1/models"]);
  });

  test("an unreachable local endpoint is reported unavailable", async () => {
    const gw = createModelGateway({
      getRouting: () => ({ roles: { local: { primary: "openai-compatible:http://127.0.0.1:18434/v1#qwen", fallback: [], pauseInsteadOfWeakerFallback: false } } }),
      localEmbedder: fakeEmbedder(),
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    const s = (await gw.status()).find((x) => x.id === "openai-compatible:http://127.0.0.1:18434");
    expect(s).toMatchObject({ kind: "local", available: false, state: "unreachable", label: "http://127.0.0.1:18434" });
  });

  test("a local endpoint that needs a key is probed with the vault key and a rejected key is not 'unreachable'", async () => {
    const providerId = "openai-compatible:http://127.0.0.1:18434";
    const seen: (string | null)[] = [];
    let accept = "right-key";
    const gw = createModelGateway({
      getRouting: () => ({ roles: { local: { primary: "openai-compatible:http://127.0.0.1:18434/v1#qwen", fallback: [], pauseInsteadOfWeakerFallback: false } } }),
      getSecret: vaultOf({ [providerId]: "right-key" }),
      localEmbedder: fakeEmbedder(),
      fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("authorization");
        seen.push(auth);
        return new Response("{}", { status: auth === `Bearer ${accept}` ? 200 : 401 });
      }) as typeof fetch,
    });
    expect((await gw.status()).find((x) => x.id === providerId)).toMatchObject({ available: true, state: "ok" });
    accept = "rotated-key";
    expect((await gw.status()).find((x) => x.id === providerId)).toMatchObject({ available: false, state: "auth-failed" });
    expect(seen).toEqual(["Bearer right-key", "Bearer right-key"]);
  });
});
