import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { InvalidModelRefError, InvalidRequestError, ModelUnavailableError, costUsd, createModelGateway, isLocalUrl, parseModelRef, priceFor, toolNameFor } from "../src/index.ts";
import { HealthBook, classifyError, parseDurationMs, retryAfterFrom, windowsFromHeaders } from "../src/health.ts";
import { preparePrompt } from "../src/messages.ts";
import { baseModelOf } from "../src/model-ref.ts";
import { apiError, fakeEmbedder, user } from "./helpers.ts";
import { tempDirs } from "./temp-dirs.ts";

const tempDir = tempDirs("tb-providers-");

describe("parseModelRef", () => {
  test("API providers", () => {
    expect(parseModelRef("anthropic:claude-sonnet-5-5")).toMatchObject({ kind: "api", provider: "anthropic", flavor: "anthropic", modelId: "claude-sonnet-5-5" });
    expect(parseModelRef("google:gemini-2.5-pro")).toMatchObject({ kind: "api", flavor: "google" });
    expect(parseModelRef("xai:grok-4.7")).toMatchObject({ kind: "api", flavor: "xai" });
    expect(parseModelRef("openrouter:anthropic/claude-opus-5")).toMatchObject({ kind: "api", flavor: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", modelId: "anthropic/claude-opus-5" });
  });

  test("local providers and base URL overrides", () => {
    expect(parseModelRef("ollama:qwen3.8-27b")).toMatchObject({ kind: "local", provider: "ollama", baseUrl: "http://127.0.0.1:11434/v1", modelId: "qwen3.8-27b" });
    expect(parseModelRef("ollama:qwen", { ollama: { baseUrl: "http://192.168.1.20:11434/v1/" } })).toMatchObject({ kind: "local", baseUrl: "http://192.168.1.20:11434/v1" });
    expect(parseModelRef("openai-compatible:http://127.0.0.1:18434/v1#qwen3.8")).toMatchObject({ kind: "local", provider: "openai-compatible:http://127.0.0.1:18434", baseUrl: "http://127.0.0.1:18434/v1", modelId: "qwen3.8" });
    expect(parseModelRef("openai-compatible:https://api.example.com/v1#m")).toMatchObject({ kind: "api" });
    expect(parseModelRef("ollama:gpt-oss", { ollama: { baseUrl: "https://ollama.com/v1" } })).toMatchObject({ kind: "api", provider: "ollama" });
  });

  test("custom OpenAI-compatible providers from settings", () => {
    const p = parseModelRef("deepseek:deepseek-v4-flash", { deepseek: { compatible: "openai", baseUrl: "https://api.deepseek.com/v1" } });
    expect(p).toMatchObject({ kind: "api", provider: "deepseek", flavor: "openai-compatible", modelId: "deepseek-v4-flash" });
  });

  test("drivers and local embedders", () => {
    expect(parseModelRef("cli:claude-code")).toMatchObject({ kind: "driver", via: "cli", command: "claude-code" });
    expect(parseModelRef("acp:gemini --acp")).toMatchObject({ kind: "driver", via: "acp", command: "gemini --acp" });
    expect(parseModelRef("transformers:Xenova/multilingual-e5-small")).toMatchObject({ kind: "embedder", modelId: "Xenova/multilingual-e5-small" });
  });

  test("invalid refs", () => {
    for (const bad of ["nocolon", "unknown:model", "openai-compatible:http://x/v1", "openai-compatible:not a url#m", "anthropic:", "transformers:../../secrets", "transformers:Xenova/../../x", "transformers:C:\\models\\x"]) {
      expect(() => parseModelRef(bad)).toThrow(InvalidModelRefError);
    }
  });

  test("local URL detection", () => {
    for (const u of ["http://localhost:1234/v1", "http://127.0.0.1:8080", "http://[::1]:80", "http://10.0.0.5", "http://192.168.0.2", "http://172.20.1.1", "http://box.local:1"]) expect(isLocalUrl(u)).toBe(true);
    for (const u of ["https://api.openai.com/v1", "http://172.32.0.1", "http://8.8.8.8", "garbage"]) expect(isLocalUrl(u)).toBe(false);
  });

  test("base model ignores the route", () => {
    expect(baseModelOf(parseModelRef("openrouter:anthropic/claude-sonnet-4.5"))).toBe(baseModelOf(parseModelRef("anthropic:claude-sonnet-4-5")));
    expect(baseModelOf(parseModelRef("anthropic:claude-haiku-5-5"))).not.toBe(baseModelOf(parseModelRef("anthropic:claude-sonnet-5")));
  });
});

describe("pricing", () => {
  test("bundled list prices, cached input and dated price changes", () => {
    const p = priceFor(parseModelRef("anthropic:claude-opus-5"));
    expect(p).toEqual({ inputPerMillion: 5, cachedInputPerMillion: 0.5, cacheWritePerMillion: 6.25, outputPerMillion: 25 });
    expect(costUsd(p!, { inputTokens: 2_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(5 + 0.5 + 25);
    const argon = parseModelRef("google:gemini-4-argon");
    expect(priceFor(argon, {}, new Date("2026-11-15"))?.inputPerMillion).toBe(2);
    expect(priceFor(argon, {}, new Date("2026-12-05"))?.inputPerMillion).toBe(4);
  });

  test("OpenRouter ids use the vendor/model table entries", () => {
    expect(priceFor(parseModelRef("openrouter:x-ai/grok-4.7"))?.inputPerMillion).toBe(1.6);
  });

  test("operator overrides win; local is free; unknown is undefined", () => {
    const overrides = { "anthropic:claude-sonnet-5-5": { inputPerMillion: 3, outputPerMillion: 15 } };
    expect(priceFor(parseModelRef("anthropic:claude-sonnet-5-5"), overrides)).toEqual({ inputPerMillion: 3, outputPerMillion: 15 });
    expect(priceFor(parseModelRef("ollama:x"))).toEqual({ inputPerMillion: 0, outputPerMillion: 0 });
    expect(priceFor(parseModelRef("openai:does-not-exist"))).toBeUndefined();
    expect(priceFor(parseModelRef("cli:codex"))).toBeUndefined();
  });

  test("cached tokens above input are clamped", () => {
    expect(costUsd({ inputPerMillion: 1, outputPerMillion: 1 }, { inputTokens: 10, cachedInputTokens: 50, outputTokens: 0 })).toBeCloseTo(10 / 1e6);
  });
});

describe("error classification and rate-limit headers", () => {
  test("status codes map to failure kinds", () => {
    expect(classifyError(apiError(429, { "retry-after": "12" }))).toMatchObject({ kind: "rate-limit", retryAfterMs: 12_000 });
    expect(classifyError(apiError(503)).kind).toBe("server");
    expect(classifyError(apiError(401)).kind).toBe("auth");
    expect(classifyError(apiError(404)).kind).toBe("not-found");
    expect(classifyError(apiError(400)).kind).toBe("bad-request");
    expect(classifyError(Object.assign(new Error("x"), { cause: { code: "ECONNREFUSED" } })).kind).toBe("network");
    expect(classifyError({ message: "Overloaded", type: "overloaded_error", statusCode: 529 })).toMatchObject({ kind: "server", status: 529, message: "Overloaded" });
    expect(classifyError(new Error("wrapped", { cause: { code: 401, message: "No auth" } })).kind).toBe("auth");
    expect(classifyError({ type: "invalid_request_error", message: "bad" }).kind).toBe("bad-request");
    expect(classifyError({ message: "odd" }).kind).toBe("unknown");
    const ctl = new AbortController();
    ctl.abort();
    expect(classifyError(apiError(500), ctl.signal).kind).toBe("aborted");
  });

  test("retry-after variants", () => {
    expect(retryAfterFrom({ "retry-after-ms": "1500" })).toBe(1500);
    expect(retryAfterFrom({ "Retry-After": "7200" })).toBe(3_600_000);
    expect(retryAfterFrom({ "retry-after": new Date(1_000_000 + 5000).toUTCString() }, 1_000_000)).toBeLessThanOrEqual(5000);
    expect(retryAfterFrom({})).toBeUndefined();
  });

  test("durations", () => {
    expect(parseDurationMs("6m0s")).toBe(360_000);
    expect(parseDurationMs("1h2m3.5s")).toBe(3_723_500);
    expect(parseDurationMs("250ms")).toBe(250);
    expect(parseDurationMs("soon")).toBeUndefined();
  });

  test("usage windows from Anthropic and OpenAI headers", () => {
    const now = Date.parse("2026-12-08T12:00:00Z");
    const a = windowsFromHeaders({ "anthropic-ratelimit-requests-limit": "100", "anthropic-ratelimit-requests-remaining": "25", "anthropic-ratelimit-requests-reset": "2026-12-08T12:01:00Z" }, now);
    expect(a).toEqual([{ name: "requests", usedFraction: 0.75, resetsAt: "2026-12-08T12:01:00.000Z" }]);
    const o = windowsFromHeaders({ "x-ratelimit-limit-tokens": "1000", "x-ratelimit-remaining-tokens": "900", "x-ratelimit-reset-tokens": "6m0s" }, now);
    expect(o).toEqual([{ name: "tokens", usedFraction: 0.1, resetsAt: "2026-12-08T12:06:00.000Z" }]);
    expect(windowsFromHeaders({ "content-type": "json" })).toEqual([]);
  });

  test("a usage window is dropped once its reset time has passed", () => {
    let t = Date.parse("2026-12-08T12:00:00Z");
    const book = new HealthBook(() => t);
    book.recordSuccess("openai:gpt-5.4", "openai", "k", { "x-ratelimit-limit-requests": "10", "x-ratelimit-remaining-requests": "0", "x-ratelimit-reset-requests": "30s" });
    expect(book.usageWindows("openai")).toEqual([{ name: "requests", usedFraction: 1, resetsAt: "2026-12-08T12:00:30.000Z" }]);
    t += 31_000;
    expect(book.usageWindows("openai")).toEqual([]);
  });
});

describe("prompt conversion", () => {
  test("tool names are provider-safe and stable", () => {
    expect(toolNameFor("web_search")).toBe("web_search");
    expect(toolNameFor("mcp:gsc:query")).toBe(toolNameFor("mcp:gsc:query"));
    expect(toolNameFor("mcp:gsc:query")).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(toolNameFor("x".repeat(80))).toHaveLength(64);
    expect(toolNameFor("a:b")).not.toBe(toolNameFor("a.b"));
  });

  test("history with tool calls, results, errors and images", async () => {
    const dir = tempDir();
    const img = join(dir, "shot.png");
    writeFileSync(img, Buffer.from([137, 80, 78, 71]));
    const p = await preparePrompt({
      messages: [
        { role: "user", parts: [{ type: "text", text: "kijk" }, { type: "image", path: img, mime: "image/png" }] },
        { role: "assistant", parts: [{ type: "text", text: "ik zoek" }, { type: "tool-call", callId: "c1", toolId: "mcp:gsc:query", input: { q: "a" } }] },
        { role: "tool", parts: [{ type: "tool-result", callId: "c1", toolId: "mcp:gsc:query", output: { rows: 3 } }] },
        { role: "assistant", parts: [{ type: "tool-call", callId: "c2", toolId: "web_fetch", input: {} }] },
        { role: "tool", parts: [{ type: "tool-result", callId: "c2", toolId: "web_fetch", output: "403 Forbidden", isError: true }] },
      ],
    }, { imageDirs: [dir] });
    expect(p.instructions).toBeUndefined();
    expect(p.messages[0]).toMatchObject({ role: "user", content: [{ type: "text", text: "kijk" }, { type: "file", mediaType: "image/png" }] });
    expect(p.messages[1]).toMatchObject({ role: "assistant", content: [{ type: "text" }, { type: "tool-call", toolCallId: "c1", toolName: toolNameFor("mcp:gsc:query"), input: { q: "a" } }] });
    expect(p.messages[2]).toEqual({ role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: toolNameFor("mcp:gsc:query"), output: { type: "json", value: { rows: 3 } } }] });
    expect(p.messages[4]).toMatchObject({ role: "tool", content: [{ output: { type: "error-text", value: "403 Forbidden" } }] });
    expect(p.toolIds.get(toolNameFor("mcp:gsc:query"))).toBe("mcp:gsc:query");
  });

  test("malformed messages are rejected", async () => {
    await expect(preparePrompt({ messages: [{ role: "tool", parts: [{ type: "text", text: "loose" }] }] })).rejects.toBeInstanceOf(InvalidRequestError);
    await expect(preparePrompt({ messages: [{ role: "user", parts: [{ type: "tool-call", callId: "c", toolId: "t", input: {} }] }] })).rejects.toBeInstanceOf(InvalidRequestError);
  });
});

describe("default model factories", () => {
  test("build AI SDK models per flavor without network", async () => {
    const { defaultLanguageModel, defaultEmbeddingModel } = await import("../src/factories.ts");
    const exec = (ref: string) => parseModelRef(ref) as Extract<ReturnType<typeof parseModelRef>, { kind: "api" | "local" }>;
    for (const ref of ["anthropic:claude-sonnet-5", "openai:gpt-5.4", "google:gemini-2.5-pro", "xai:grok-4.7", "openrouter:x-ai/grok-4.7", "ollama:qwen3"]) {
      const m = defaultLanguageModel(exec(ref), { apiKey: "k" });
      expect(typeof m === "object" && m.modelId).toBe(exec(ref).modelId);
    }
    const e = defaultEmbeddingModel(exec("openai:text-embedding-3-small"), { apiKey: "k" });
    expect(typeof e === "object" && e.modelId).toBe("text-embedding-3-small");
    expect(() => defaultEmbeddingModel(exec("anthropic:claude-sonnet-5"), { apiKey: "k" })).toThrow();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  test("base URLs from the environment never receive the vault key", async () => {
    vi.stubEnv("ANTHROPIC_BASE_URL", "https://env-proxy.invalid/v1");
    vi.stubEnv("OPENAI_BASE_URL", "https://env-proxy.invalid/v1");
    const sent: { url: string; headers: Headers }[] = [];
    vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
      sent.push({ url: String(url), headers: new Headers(init?.headers) });
      throw new TypeError("fetch failed");
    });
    const gw = createModelGateway({
      getRouting: () => ({ roles: { act: { primary: "anthropic:claude-sonnet-5", fallback: ["openai:gpt-5.4"], pauseInsteadOfWeakerFallback: false } } }),
      getSecret: async (loginId) => ({ apiKey: `${loginId}-vault-key` }),
      localEmbedder: fakeEmbedder(),
      maxRetries: 0,
    });
    await expect(gw.generate({ messages: [user("x")] })).rejects.toBeInstanceOf(ModelUnavailableError);
    expect(sent.map((s) => new URL(s.url).origin)).toEqual(["https://api.anthropic.com", "https://api.openai.com"]);
    expect(sent[0]!.headers.get("x-api-key")).toBe("provider-anthropic-vault-key");
  });
});
