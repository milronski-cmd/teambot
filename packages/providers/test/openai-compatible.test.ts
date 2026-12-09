import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createModelGateway, toolNameFor } from "../src/index.ts";
import { collect, fakeEmbedder, user, vaultOf } from "./helpers.ts";

/**
 * A loopback OpenAI-compatible server (what Ollama, LM Studio and llama.cpp expose), so the real
 * AI SDK provider path is exercised end to end without leaving the machine.
 */
interface Seen {
  path: string;
  auth: string | undefined;
  body: Record<string, unknown>;
}

let server: Server;
let base = "";
const seen: Seen[] = [];

const sse = (chunks: unknown[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
const chunk = (delta: Record<string, unknown>, finish: string | null = null, usage?: Record<string, number>) => ({
  id: "c1",
  object: "chat.completion.chunk",
  created: 1,
  model: "m",
  choices: finish === "usage-only" ? [] : [{ index: 0, delta, finish_reason: finish }],
  ...(usage ? { usage } : {}),
});

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const part of req) raw += String(part);
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await readBody(req);
    seen.push({ path: req.url ?? "", auth: req.headers.authorization, body });
    const model = String(body.model ?? "");
    if (req.url === "/v1/models") return void res.writeHead(200, { "content-type": "application/json" }).end('{"data":[]}');
    if (req.url === "/v1/embeddings") {
      const input = body.input as string[];
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ data: input.map((_, i) => ({ object: "embedding", index: i, embedding: [i, 1, 0] })), usage: { prompt_tokens: 3, total_tokens: 3 } }));
    }
    if (model === "limited") {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "20", "x-ratelimit-limit-requests": "10", "x-ratelimit-remaining-requests": "0" });
      return void res.end(JSON.stringify({ error: { message: "rate limited", type: "rate_limit" } }));
    }
    res.writeHead(200, { "content-type": "text/event-stream", "x-ratelimit-limit-requests": "10", "x-ratelimit-remaining-requests": "7" });
    if (model === "tooler") {
      return void res.end(
        sse([
          chunk({ role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: toolNameFor("mcp:gsc:query"), arguments: '{"q":' } }] }),
          chunk({ tool_calls: [{ index: 0, function: { arguments: '"seo"}' } }] }),
          chunk({}, "tool_calls"),
          chunk({}, "usage-only", { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 }),
        ]),
      );
    }
    res.end(sse([chunk({ role: "assistant", content: "Hallo " }), chunk({ content: "daar." }), chunk({}, "stop"), chunk({}, "usage-only", { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 })]));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

const ref = (model: string) => `openai-compatible:${base}#${model}`;

describe("OpenAI-compatible endpoint through the real AI SDK provider", () => {
  test("streams text with usage, sends the vault key and records rate-limit windows", async () => {
    const providerId = `openai-compatible:${new URL(base).origin}`;
    const gw = createModelGateway({
      getRouting: () => ({ roles: { local: { primary: ref("chat"), fallback: [], pauseInsteadOfWeakerFallback: false } } }),
      getSecret: vaultOf({ [providerId]: "local-test-key" }),
      localEmbedder: fakeEmbedder(),
      maxRetries: 0,
    });
    const out = await gw.generate({ role: "local", system: "Antwoord kort.", messages: [user("hoi")] });
    expect(out).toMatchObject({ text: "Hallo daar.", model: ref("chat"), usage: { inputTokens: 12, outputTokens: 3, costUsd: 0 } });
    const call = seen.findLast((s) => s.path === "/v1/chat/completions")!;
    expect(call.auth).toBe("Bearer local-test-key");
    expect(call.body.messages).toEqual([{ role: "system", content: "Antwoord kort." }, { role: "user", content: "hoi" }]);
    const status = (await gw.status()).find((s) => s.id === providerId);
    expect(status).toMatchObject({ kind: "local", available: true, usageWindows: [{ name: "requests", usedFraction: 0.3 }] });
  });

  test("tool calls stream back under the TeamBot tool id", async () => {
    const gw = createModelGateway({ getRouting: () => ({ roles: {} }), localEmbedder: fakeEmbedder(), maxRetries: 0 });
    const chunks = await collect(
      gw.stream({ model: ref("tooler"), messages: [user("zoek")], tools: [{ id: "mcp:gsc:query", description: "Search Console query", inputSchema: { type: "object", properties: { q: { type: "string" } } } }] }),
    );
    expect(chunks.filter((c) => c.type === "tool-call")).toEqual([{ type: "tool-call", callId: "call_1", toolId: "mcp:gsc:query", input: { q: "seo" } }]);
    expect(chunks.at(-1)).toMatchObject({ type: "finish", reason: "tool-calls", usage: { inputTokens: 20, outputTokens: 8 } });
    const sentTools = seen.findLast((s) => s.path === "/v1/chat/completions")!.body.tools as { function: { name: string } }[];
    expect(sentTools[0]!.function.name).toBe(toolNameFor("mcp:gsc:query"));
  });

  test("a real 429 benches the model and the configured fallback answers", async () => {
    const gw = createModelGateway({
      getRouting: () => ({ roles: { cheap: { primary: ref("limited"), fallback: [ref("chat")], pauseInsteadOfWeakerFallback: false } } }),
      localEmbedder: fakeEmbedder(),
      maxRetries: 0,
    });
    const out = await gw.generate({ role: "cheap", messages: [user("x")] });
    expect(out.model).toBe(ref("chat"));
    expect(await gw.resolve("cheap")).toBe(ref("chat"));
  });

  test("embeddings through a local endpoint", async () => {
    const gw = createModelGateway({
      getRouting: () => ({ roles: { embedding: { primary: ref("nomic-embed-text"), fallback: [], pauseInsteadOfWeakerFallback: false } } }),
      localEmbedder: fakeEmbedder(),
      maxRetries: 0,
    });
    expect(await gw.embed(["a", "b"])).toEqual({ vectors: [[0, 1, 0], [1, 1, 0]], model: ref("nomic-embed-text") });
  });
});
