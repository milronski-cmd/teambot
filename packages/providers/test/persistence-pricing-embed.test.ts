import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { MockEmbeddingModelV4 } from "ai/test";
import type { RoutingPolicy } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { costUsd, createModelGateway, createTransformersEmbedder, estimateInputTokens, parseModelRef, priceFor } from "../src/index.ts";
import { apiError, fakeEmbedder, gatewayWith, manualClock, mockEmbedding, scripted, textParts, user, vaultOf } from "./helpers.ts";

const choice = (primary: string, fallback: string[] = []) => ({ primary, fallback, pauseInsteadOfWeakerFallback: false });
const routing = (roles: RoutingPolicy["roles"]): RoutingPolicy => ({ roles });

describe("benches and usage windows survive a restart when a Db is given", () => {
  test("a rate-limited model stays skipped by a new gateway on the same database, until its wait passes", async () => {
    const db = Db.memory();
    const clock = manualClock();
    const SONNET = "anthropic:claude-sonnet-5-5";
    const GPT = "openai:gpt-5.4";
    const before = gatewayWith(
      { [SONNET]: scripted(SONNET, [apiError(429, { "retry-after": "120" })]), [GPT]: scripted(GPT, [textParts("ok")], { "x-ratelimit-limit-requests": "10", "x-ratelimit-remaining-requests": "5" }) },
      routing({ act: choice(SONNET, [GPT]) }),
      { db, now: clock.now },
    ).gw;
    expect((await before.generate({ messages: [user("x")] })).model).toBe(GPT);

    const after = gatewayWith({}, routing({ act: choice(SONNET, [GPT]) }), { db, now: clock.now }).gw;
    expect(await after.resolve("act")).toBe(GPT);
    const openai = (await after.status()).find((s) => s.id === "openai");
    expect(openai?.usageWindows).toEqual([{ name: "requests", usedFraction: 0.5 }]);
    clock.advance(121_000);
    expect(await after.resolve("act")).toBe(SONNET);
  });

  test("a rejected key is not persisted: a restart tries it again", async () => {
    const db = Db.memory();
    const SONNET = "anthropic:claude-sonnet-5-5";
    const first = gatewayWith({ [SONNET]: scripted(SONNET, [apiError(401)]) }, routing({ act: choice(SONNET) }), { db }).gw;
    await expect(first.generate({ messages: [user("x")] })).rejects.toMatchObject({ code: "model-unavailable" });
    const second = gatewayWith({}, routing({ act: choice(SONNET) }), { db }).gw;
    expect(await second.resolve("act")).toBe(SONNET);
    expect(JSON.stringify(db.all("SELECT json FROM providers_health"))).not.toContain("sk-ant");
  });
});

describe("prices", () => {
  test.each([
    ["anthropic:claude-opus-5-5", 4, 0.2, 5, 20],
    ["anthropic:claude-sonnet-5-5", 2, 0.1, 2.5, 10],
    ["anthropic:claude-haiku-5-5", 0.1, 0.01, 0.125, 0.5],
    ["anthropic:claude-opus-4-8", 5, 0.5, 6.25, 25],
    ["anthropic:claude-sonnet-4-6", 3, 0.3, 3.75, 15],
    ["openrouter:anthropic/claude-opus-5.5", 4, 0.2, 5, 20],
  ])("%s is in the bundled snapshot, so budgets can stop it", (ref, input, cached, write, output) => {
    expect(priceFor(parseModelRef(ref))).toMatchObject({ inputPerMillion: input, cachedInputPerMillion: cached, cacheWritePerMillion: write, outputPerMillion: output });
  });

  test("cache writes are billed at their own rate", () => {
    const p = priceFor(parseModelRef("anthropic:claude-opus-5-5"))!;
    expect(costUsd(p, { inputTokens: 1_000_000, cacheWriteTokens: 1_000_000, outputTokens: 0 })).toBeCloseTo(5);
    expect(costUsd(p, { inputTokens: 3_000_000, cachedInputTokens: 1_000_000, cacheWriteTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(4 + 0.2 + 5 + 20);
  });

  test("long prompts are billed at the long-context tier", () => {
    const haiku = priceFor(parseModelRef("anthropic:claude-haiku-5-5"))!;
    expect(costUsd(haiku, { inputTokens: 100_000, outputTokens: 0 })).toBeCloseTo(0.01);
    expect(costUsd(haiku, { inputTokens: 200_000, outputTokens: 10_000 })).toBeCloseTo(0.2 * 0.5 + 0.01 * 2.5);
    const gemini = priceFor(parseModelRef("google:gemini-2.5-pro"))!;
    expect(costUsd(gemini, { inputTokens: 300_000, outputTokens: 0 })).toBeCloseTo(0.3 * 2.5);
  });

  test("the input estimate counts text, tool schemas and images", () => {
    expect(estimateInputTokens({ system: "abcd", messages: [user("efgh")] })).toBe(2);
    const withImage = estimateInputTokens({ messages: [{ role: "user", parts: [{ type: "image", path: "C:\\x.png", mime: "image/png" }] }] });
    expect(withImage).toBe(1600);
    const withTools = estimateInputTokens({ messages: [], tools: [{ id: "t", description: "d".repeat(39), inputSchema: {} }] });
    expect(withTools).toBe(11);
  });

  test("usage with cache writes from a model call is priced with the write rate", async () => {
    const SONNET = "anthropic:claude-sonnet-5-5";
    const m = scripted(SONNET, [[
      { type: "stream-start", warnings: [] },
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "ok" },
      { type: "text-end", id: "t" },
      { type: "finish", usage: { inputTokens: { total: 1_000_000, noCache: 0, cacheRead: 0, cacheWrite: 1_000_000 }, outputTokens: { total: 0, text: 0, reasoning: 0 } }, finishReason: { unified: "stop", raw: "end_turn" } },
    ]]);
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }));
    expect((await gw.generate({ messages: [user("x")] })).usage.costUsd).toBeCloseTo(2.5);
  });
});

describe("embeddings", () => {
  test("an E5 model behind an endpoint gets the query/passage prefix, the whole batch on one model", async () => {
    const seenValues: string[][] = [];
    const gw = createModelGateway({
      getRouting: () => routing({ embedding: choice("ollama:multilingual-e5-large") }),
      localEmbedder: fakeEmbedder(),
      embeddingModel: (p) =>
        new MockEmbeddingModelV4({
          provider: "ollama",
          modelId: p.modelId,
          maxEmbeddingsPerCall: 100,
          doEmbed: async ({ values }) => {
            seenValues.push(values);
            return { embeddings: values.map(() => [1, 0]), warnings: [] };
          },
        }),
    });
    expect(await gw.embed(["a", "b"], { kind: "passage" })).toEqual({ vectors: [[1, 0], [1, 0]], model: "ollama:multilingual-e5-large" });
    await gw.embed(["c"]);
    expect(seenValues).toEqual([["passage: a", "passage: b"], ["query: c"]]);
  });

  test("an aborted embed call stops without falling back", async () => {
    const local = fakeEmbedder();
    let fallbackCalls = 0;
    const gw = createModelGateway({
      getRouting: () => routing({ embedding: choice("transformers:Xenova/multilingual-e5-small", ["openai:text-embedding-3-small"]) }),
      getSecret: vaultOf({ openai: "k" }),
      localEmbedder: local,
      embeddingModel: (p) => {
        fallbackCalls++;
        return mockEmbedding(p.ref);
      },
    });
    const ctl = new AbortController();
    ctl.abort();
    await expect(gw.embed(["x"], { signal: ctl.signal })).rejects.toBeDefined();
    expect(fallbackCalls).toBe(0);
  });

  test("the real embedder with downloading off and an empty cache fails at once, without loading transformers.js", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "tb-providers-models-"));
    const embedder = createTransformersEmbedder({ cacheDir, allowDownload: false });
    const started = Date.now();
    await expect(embedder.embed("Xenova/multilingual-e5-small", ["x"], "query")).rejects.toMatchObject({ name: "LocalModelUnavailableError", reason: "download-off" });
    expect(Date.now() - started).toBeLessThan(200);
    expect(embedder.state("Xenova/multilingual-e5-small")).toBe("not-downloaded");
    expect(embedder.info?.("Xenova/multilingual-e5-small")).toEqual({ state: "missing", downloadAllowed: false });
    const gw = createModelGateway({ getRouting: () => routing({}), localEmbedder: embedder });
    await expect(gw.embed(["x"])).rejects.toMatchObject({ code: "model-unavailable", role: "embedding" });
    expect((await gw.status()).find((s) => s.id === "transformers")).toMatchObject({
      state: "not-installed",
      available: false,
      detail: "Xenova/multilingual-e5-small: not downloaded; downloading is off in Settings",
    });
  });
});
