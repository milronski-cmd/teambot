import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentDefinition, Settings, type LocalEmbeddingStatus, type Message, type ProviderStatus, type Run } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { homePaths } from "../../src/paths.ts";
import { createSettingsStore } from "../../src/settings-store.ts";
import { bootEngine, fakeModelSettings, setupE2e, teardownE2e, waitFor, type E2eContext, type Engine } from "./harness.ts";

/**
 * The embedding role is left on the default local model, whose files are not in the fresh home. Outside requests
 * never answer (an offline PC whose connection hangs) or fail at once, so any attempt to download shows up as a
 * hang or a recorded request.
 */
let ctx: E2eContext;
let engine: Engine;
let guard: typeof fetch;
let outsideMode: "hang" | "fail" = "hang";
const outside: { url: string; signal?: AbortSignal | null }[] = [];

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const at = new Date().toISOString();
const agent = AgentDefinition.parse({ id: "agt_probe", slug: "probe", name: "Probe", role: "test", model: { primary: "role:act" }, createdAt: at, updatedAt: at });

beforeAll(async () => {
  ctx = await setupE2e();
  guard = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (LOOPBACK.has(url.hostname)) return guard(input, init);
    outside.push({ url: url.href, signal: init?.signal });
    if (outsideMode === "fail") return Promise.reject(new TypeError("fetch failed: getaddrinfo ENOTFOUND huggingface.co"));
    return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)));
  }) as typeof fetch;
  const home = mkdtempSync(join(tmpdir(), "tb5-e2e-embed-"));
  ctx.homes.push(home);
  const seed = new Db(homePaths(home).db);
  try {
    const { embedding: _local, ...routing } = fakeModelSettings(ctx.model.baseUrl).routing;
    createSettingsStore({ db: seed }).save(Settings.parse({ ...fakeModelSettings(ctx.model.baseUrl), routing }));
  } finally {
    seed.close();
  }
  engine = await bootEngine(ctx.model, { home });
}, 60_000);

afterAll(async () => {
  await engine?.stop();
  globalThis.fetch = guard;
  await teardownE2e(ctx);
});

const status = () => engine.api<LocalEmbeddingStatus>("/embeddings/model");
const settings = () => engine.api<Settings>("/settings");
const allowDownload = async (on: boolean) => engine.api<Settings>("/settings", { method: "PUT", json: { ...(await settings()), embeddings: { allowModelDownload: on } } });
const timed = async <T>(fn: () => Promise<T>): Promise<{ value: T; ms: number }> => {
  const started = performance.now();
  const value = await fn();
  return { value, ms: performance.now() - started };
};

describe("the local embedding model with downloading off (the default)", () => {
  test("nothing is downloaded and nothing waits: skills route by keywords, memory recalls by keywords, a chat run finishes", async () => {
    expect((await settings()).embeddings).toEqual({ allowModelDownload: false });
    expect(await status()).toEqual({ model: "transformers:Xenova/multilingual-e5-small", inUse: true, allowDownload: false, state: "missing", source: "huggingface.co", sizeMb: 130 });

    const offer = await timed(() => engine.services.skills.offer(agent, { type: "general", text: "Find keywords with search volume for our new category page" }));
    expect(offer.ms).toBeLessThan(1500);
    expect(offer.value.suggested.map((s) => s.skillId)).toContain("keyword-research");

    engine.services.memory.write({ kind: "fact", scope: { level: "global" }, content: "Bakkerij Jansen wants the weekly report every Monday morning.", source: { kind: "user", at } }, "user");
    const recall = await timed(() => engine.services.memory.search({ query: "weekly report Bakkerij Jansen" }));
    expect(recall.ms).toBeLessThan(1500);
    expect(recall.value[0]).toMatchObject({ why: "keyword", item: { content: expect.stringContaining("Bakkerij Jansen") } });

    const chat = await timed(async () => {
      const { threadId } = await engine.api<{ run: Run; threadId: string }>("/chat", { json: { text: "What does Bakkerij Jansen want?" } });
      return waitFor("the reply", async () => (await engine.api<Message[]>(`/threads/${threadId}/messages`)).find((m) => m.role === "agent"), 10_000);
    });
    expect(chat.ms).toBeLessThan(5000);

    expect(outside).toEqual([]);
    const row = (await engine.api<ProviderStatus[]>("/providers")).find((p) => p.id === "transformers");
    expect(row).toMatchObject({ state: "not-installed", available: false, detail: "Xenova/multilingual-e5-small: not downloaded; downloading is off in Settings" });
    expect((await engine.raw("/embeddings/model/download", { method: "POST" })).status).toBe(409);
  }, 30_000);
});

describe("turning the download on and off in Settings, without a restart", () => {
  test("on starts the download in the background, off aborts it; runs never wait for it", async () => {
    outsideMode = "hang";
    await allowDownload(true);
    expect(await waitFor("downloading", async () => ((await status()).state === "downloading" ? true : undefined))).toBe(true);
    await waitFor("a request for the model files", () => (outside.length > 0 ? true : undefined));
    for (const r of outside) expect(r.url).toMatch(/^https:\/\/huggingface\.co\/Xenova\/multilingual-e5-small\//);

    const offer = await timed(() => engine.services.skills.offer(agent, { type: "general", text: "Find keywords with search volume" }));
    expect(offer.ms).toBeLessThan(1500);
    expect(offer.value.suggested.map((s) => s.skillId)).toContain("keyword-research");
    const recall = await timed(() => engine.services.memory.search({ query: "Bakkerij Jansen" }));
    expect(recall.ms).toBeLessThan(1500);
    expect(recall.value.length).toBeGreaterThan(0);

    await allowDownload(false);
    expect(await waitFor("missing again", async () => ((await status()).state === "missing" ? true : undefined))).toBe(true);
    expect(outside.every((r) => r.signal?.aborted)).toBe(true);
  }, 60_000);

  test("a failed download shows as a status with the reason, and can be retried", async () => {
    outsideMode = "fail";
    outside.length = 0;
    await allowDownload(true);
    const failed = await waitFor("failed", async () => {
      const s = await status();
      return s.state === "failed" ? s : undefined;
    });
    expect(failed.error).toBeTruthy();
    expect(outside.length).toBeGreaterThan(0);
    const before = outside.length;
    const retried = await engine.api<LocalEmbeddingStatus>("/embeddings/model/download", { method: "POST" });
    expect(["downloading", "failed"]).toContain(retried.state);
    await waitFor("a new attempt", () => (outside.length > before ? true : undefined));
    await allowDownload(false);
  }, 60_000);
});
