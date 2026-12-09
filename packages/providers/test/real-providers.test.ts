import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createModelGateway } from "../src/index.ts";
import { fakeBudget, fakeEmbedder, user, vaultOf } from "./helpers.ts";

/**
 * Loopback servers that speak the Anthropic Messages and OpenRouter (OpenAI chat) streaming formats, so the real
 * AI SDK providers run end to end without leaving the machine.
 */
interface Seen {
  path: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown>;
}

let server: Server;
let base = "";
const seen: Seen[] = [];

const anthropicSse = (events: Record<string, unknown>[]) => events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const openaiSse = (chunks: unknown[]) => chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  let raw = "";
  for await (const part of req) raw += String(part);
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

beforeAll(async () => {
  server = createServer(async (req, res) => {
    const body = await readBody(req);
    seen.push({ path: req.url ?? "", headers: req.headers, body });
    if (req.url === "/anthropic/v1/messages") {
      res.writeHead(200, { "content-type": "text/event-stream", "anthropic-ratelimit-requests-limit": "100", "anthropic-ratelimit-requests-remaining": "99" });
      return void res.end(
        anthropicSse([
          { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: String(body.model), content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 200, cache_creation_input_tokens: 10_000, cache_read_input_tokens: 50_000, output_tokens: 1 } } },
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
          { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Goedemorgen." } },
          { type: "content_block_stop", index: 0 },
          { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1000 } },
          { type: "message_stop" },
        ]),
      );
    }
    if (req.url === "/openrouter/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
      return void res.end(
        openaiSse([
          chunk({ role: "assistant", content: "Via router." }, null),
          chunk({}, "stop"),
          { id: "c1", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100, cost: 0.0123 } },
        ]),
      );
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("Anthropic through the real AI SDK provider", () => {
  test("asks for automatic prompt caching and prices cache reads and writes at their own rates", async () => {
    const budget = fakeBudget();
    const gw = createModelGateway({
      getRouting: () => ({ roles: { act: { primary: "anthropic:claude-sonnet-5-5", fallback: [], pauseInsteadOfWeakerFallback: false } } }),
      getProviders: () => ({ anthropic: { enabled: true, baseUrl: `${base}/anthropic/v1`, hasKey: true } }),
      getSecret: vaultOf({ anthropic: "sk-ant-loopback" }),
      budget,
      localEmbedder: fakeEmbedder(),
      maxRetries: 0,
    });
    const out = await gw.generate({ system: "Je bent kort.", messages: [user("hoi")], agentId: "agt_1", runId: "run_1" });
    const call = seen.findLast((s) => s.path === "/anthropic/v1/messages")!;
    expect(call.headers["x-api-key"]).toBe("sk-ant-loopback");
    expect(call.body.cache_control).toEqual({ type: "ephemeral" });
    expect(out.text).toBe("Goedemorgen.");
    expect(out.usage).toMatchObject({ inputTokens: 60_200, cachedInputTokens: 50_000, outputTokens: 1000 });
    // claude-sonnet-5-5: $2 fresh input, $0.10 cache read, $2.50 cache write, $10 output per million
    expect(out.usage.costUsd).toBeCloseTo((200 * 2 + 50_000 * 0.1 + 10_000 * 2.5 + 1000 * 10) / 1e6, 9);
    expect(budget.records).toEqual([{ agentId: "agt_1", runId: "run_1", usage: out.usage }]);
    expect((await gw.status()).find((s) => s.id === "anthropic")).toMatchObject({ state: "ok", usageWindows: [{ name: "requests", usedFraction: 0.01 }] });
  });
});

describe("OpenRouter through the real AI SDK provider", () => {
  test("asks for usage accounting and books the cost OpenRouter reports", async () => {
    const budget = fakeBudget();
    const gw = createModelGateway({
      getRouting: () => ({ roles: { act: { primary: "openrouter:some-vendor/unpriced-model", fallback: [], pauseInsteadOfWeakerFallback: false } } }),
      getProviders: () => ({ openrouter: { enabled: true, baseUrl: `${base}/openrouter`, hasKey: true } }),
      getSecret: vaultOf({ openrouter: "sk-or-loopback" }),
      budget,
      localEmbedder: fakeEmbedder(),
      maxRetries: 0,
    });
    const out = await gw.generate({ messages: [user("hoi")], agentId: "agt_1" });
    const call = seen.findLast((s) => s.path === "/openrouter/chat/completions")!;
    expect(call.body.usage).toEqual({ include: true });
    expect(call.headers.authorization).toBe("Bearer sk-or-loopback");
    expect(out).toMatchObject({ text: "Via router.", usage: { inputTokens: 1000, outputTokens: 100, costUsd: 0.0123 } });
    expect(budget.records[0]!.usage.costUsd).toBe(0.0123);
  });
});
