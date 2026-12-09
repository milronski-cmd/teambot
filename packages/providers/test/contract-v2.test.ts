import { describe, expect, test } from "vitest";
import { errorStatus, modelErrorCode, type ModelErrorCode, type RoutingPolicy } from "@teambot/contracts";
import {
  BudgetExceededError,
  InvalidModelRefError,
  InvalidRequestError,
  ModelStreamError,
  ModelUnavailableError,
  NoModelForRoleError,
  PausedForModel,
  RequiresDriverError,
  StructuredOutputError,
  createModelGateway,
  toolNameFor,
} from "../src/index.ts";
import { AUTH_RETRY_MS } from "../src/health.ts";
import { apiError, collect, fakeBudget, fakeEmbedder, gatewayWith, manualClock, scripted, textParts, user, vaultOf } from "./helpers.ts";

const SONNET = "anthropic:claude-sonnet-5-5";
const GPT = "openai:gpt-5.4";
const choice = (primary: string, fallback: string[] = []) => ({ primary, fallback, pauseInsteadOfWeakerFallback: false });
const routing = (roles: RoutingPolicy["roles"]): RoutingPolicy => ({ roles });

describe("errors carry contract codes", () => {
  test.each<[Error, ModelErrorCode, number]>([
    [new PausedForModel({ model: SONNET, reason: "rate-limit", skipped: [] }), "paused-for-model", 500],
    [new ModelUnavailableError("act", []), "model-unavailable", 500],
    [new NoModelForRoleError("cheap"), "no-model-for-role", 409],
    [new RequiresDriverError("cli:codex"), "requires-driver", 409],
    [new BudgetExceededError("agt_1", 0.01), "budget-exceeded", 429],
    [new ModelStreamError(SONNET, "server", new Error("x")), "model-stream-error", 500],
    [new StructuredOutputError("{"), "structured-output", 500],
    [new InvalidModelRefError("x", "y"), "invalid-model-ref", 400],
    [new InvalidRequestError("bad"), "invalid-request", 400],
  ])("%s", (err, code, status) => {
    expect(modelErrorCode(err)).toBe(code);
    expect(errorStatus(err)).toBe(status);
  });
});

describe("tool calls", () => {
  const tools = [{ id: "mcp:gsc:query", description: "Search Console", inputSchema: { type: "object", properties: { q: { type: "string" } } } }];
  const toolStream = (input: string) => [
    { type: "stream-start" as const, warnings: [] },
    { type: "tool-call" as const, toolCallId: "call_1", toolName: toolNameFor("mcp:gsc:query"), input },
    { type: "finish" as const, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } }, finishReason: { unified: "tool-calls" as const, raw: "tool_use" } },
  ];

  test("arguments that are not valid JSON arrive flagged invalid with input {}", async () => {
    const m = scripted(SONNET, [toolStream('{"q": "seo"')]);
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }));
    const calls = (await collect(gw.stream({ messages: [user("zoek")], tools }))).filter((c) => c.type === "tool-call");
    expect(calls).toEqual([{ type: "tool-call", callId: "call_1", toolId: "mcp:gsc:query", input: {}, invalid: true }]);
  });

  test("arguments that are JSON but not an object are flagged invalid too", async () => {
    const m = scripted(SONNET, [toolStream('["seo"]')]);
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }));
    const calls = (await collect(gw.stream({ messages: [user("zoek")], tools }))).filter((c) => c.type === "tool-call");
    expect(calls).toEqual([{ type: "tool-call", callId: "call_1", toolId: "mcp:gsc:query", input: {}, invalid: true }]);
  });

  test("valid arguments carry no invalid flag", async () => {
    const m = scripted(SONNET, [toolStream('{"q":"seo"}')]);
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }));
    const calls = (await collect(gw.stream({ messages: [user("zoek")], tools }))).filter((c) => c.type === "tool-call");
    expect(calls).toEqual([{ type: "tool-call", callId: "call_1", toolId: "mcp:gsc:query", input: { q: "seo" } }]);
  });
});

describe("structured output is validated against the schema", () => {
  const schema = { type: "object", properties: { verdict: { type: "string", enum: ["nothing-needed", "act"] }, score: { type: "integer", minimum: 0 } }, required: ["verdict"], additionalProperties: false };

  test("matching output is returned parsed", async () => {
    const m = scripted(SONNET, [textParts('{"verdict": "nothing-needed", "score": 3}')]);
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }));
    expect((await gw.generate({ messages: [user("check")], responseSchema: schema })).json).toEqual({ verdict: "nothing-needed", score: 3 });
  });

  test("JSON that breaks the schema is a structured-output error, and the call is still booked", async () => {
    const m = scripted(SONNET, [textParts('{"verdict": "maybe", "score": -1}')]);
    const budget = fakeBudget();
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }), { budget });
    const err = await gw.generate({ messages: [user("check")], responseSchema: schema, agentId: "agt_1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StructuredOutputError);
    expect(err).toMatchObject({ code: "structured-output", model: SONNET, text: '{"verdict": "maybe", "score": -1}' });
    expect((err as StructuredOutputError).issues.map((i) => i.split(":")[0])).toEqual(["verdict", "score"]);
    expect(budget.records).toHaveLength(1);
  });

  test("output that is not JSON at all", async () => {
    const m = scripted(SONNET, [textParts("Sure! Here you go.")]);
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }));
    await expect(gw.generate({ messages: [user("check")], responseSchema: schema })).rejects.toMatchObject({ code: "structured-output", issues: [] });
  });

  test("a schema that cannot be checked is refused before any model is called", async () => {
    const m = scripted(SONNET, [textParts("{}")]);
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }));
    await expect(gw.generate({ messages: [user("x")], responseSchema: { not: { type: "string" } } })).rejects.toMatchObject({ code: "invalid-request" });
    expect(m.calls).toBe(0);
  });
});

describe("usage booking", () => {
  const prompt = "x".repeat(4000);

  test("a stream that fails after output books an estimate of what was used", async () => {
    const m = scripted(SONNET, [[
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "y".repeat(400) },
      { type: "error", error: apiError(500) },
    ]]);
    const budget = fakeBudget();
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }), { budget });
    const err = await collect(gw.stream({ messages: [user(prompt)], agentId: "agt_1", runId: "run_1" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelStreamError);
    expect(budget.records).toHaveLength(1);
    const booked = budget.records[0]!;
    expect(booked).toMatchObject({ agentId: "agt_1", runId: "run_1", usage: { inputTokens: 1000, outputTokens: 100 } });
    // claude-sonnet-5-5: $2 in, $10 out per million
    expect(booked.usage.costUsd).toBeCloseTo((1000 * 2 + 100 * 10) / 1e6, 9);
    expect((err as ModelStreamError).usage).toEqual(booked.usage);
  });

  test("a stream the caller stops reading is booked once and the request is cancelled", async () => {
    let cancelled = false;
    const m = scripted(SONNET, [() => new ReadableStream({
      start(c) {
        c.enqueue({ type: "stream-start", warnings: [] });
        c.enqueue({ type: "text-start", id: "t" });
        c.enqueue({ type: "text-delta", id: "t", delta: "abcd".repeat(10) });
      },
      cancel() {
        cancelled = true;
      },
    })]);
    const budget = fakeBudget();
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }), { budget });
    for await (const chunk of gw.stream({ messages: [user(prompt)], agentId: "agt_1" })) {
      if (chunk.type === "text") break;
    }
    expect(budget.records).toHaveLength(1);
    expect(budget.records[0]!.usage).toMatchObject({ inputTokens: 1000, outputTokens: 10 });
    await new Promise((r) => setTimeout(r, 10));
    expect(cancelled).toBe(true);
  });

  test("a stream that dies while the model writes tool arguments books the prompt and the streamed arguments", async () => {
    const m = scripted(SONNET, [[
      { type: "stream-start", warnings: [] },
      { type: "tool-input-start", id: "call_1", toolName: "web_fetch" },
      { type: "tool-input-delta", id: "call_1", delta: '{"url": "https://exa' },
      { type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
    ]]);
    const budget = fakeBudget();
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }), { budget });
    await expect(collect(gw.stream({ messages: [user(prompt)], agentId: "agt_1" }))).rejects.toBeDefined();
    expect(budget.records).toHaveLength(1);
    expect(budget.records[0]!.usage).toMatchObject({ inputTokens: 1000, outputTokens: 5 });
  });

  test("a stream whose first event is an error books nothing", async () => {
    const m = scripted(SONNET, [[{ type: "stream-start", warnings: [] }, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }]]);
    const budget = fakeBudget();
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }), { budget });
    await expect(gw.generate({ messages: [user(prompt)], agentId: "agt_1" })).rejects.toBeDefined();
    expect(budget.records).toEqual([]);
  });

  test("a call that fails before any output books nothing (the provider bills nothing either)", async () => {
    const budget = fakeBudget();
    const { gw } = gatewayWith({ [SONNET]: scripted(SONNET, [apiError(429)]) }, routing({ act: choice(SONNET) }), { budget });
    await expect(gw.generate({ messages: [user(prompt)], agentId: "agt_1" })).rejects.toBeInstanceOf(ModelUnavailableError);
    expect(budget.records).toEqual([]);
  });

  test("a completed call is booked exactly once, also when the caller stops after the finish", async () => {
    const budget = fakeBudget();
    const { gw } = gatewayWith({ [SONNET]: scripted(SONNET, [textParts("ok")]) }, routing({ act: choice(SONNET) }), { budget });
    for await (const chunk of gw.stream({ messages: [user("x")], agentId: "agt_1" })) if (chunk.type === "finish") break;
    expect(budget.records).toHaveLength(1);
  });

  test("allow() gets the estimated input cost, so an agent at its limit is stopped before a large prompt", async () => {
    const m = scripted(SONNET, [textParts("ok")]);
    const budget = fakeBudget((estimate) => estimate < 0.001);
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }), { budget });
    await gw.generate({ messages: [user("short")], agentId: "agt_1" });
    const big = "z".repeat(4 * 1000 * 1000);
    await expect(gw.generate({ messages: [user(big)], agentId: "agt_1" })).rejects.toMatchObject({ code: "budget-exceeded" });
    expect(budget.estimates[1]).toBeCloseTo(2, 2);
    expect(m.calls).toBe(1);
  });

  test("without an agentId nothing is checked or booked", async () => {
    const budget = fakeBudget(false);
    const { gw } = gatewayWith({ [SONNET]: scripted(SONNET, [textParts("ok")]) }, routing({ act: choice(SONNET) }), { budget });
    await gw.generate({ messages: [user("x")] });
    expect(budget.estimates).toEqual([]);
    expect(budget.records).toEqual([]);
  });
});

describe("provider keys", () => {
  test("keys are read from the vault login provider-<id>, field apiKey only", async () => {
    const asked: string[] = [];
    const gw = createModelGateway({
      getRouting: () => routing({ act: choice(SONNET, ["openrouter:anthropic/claude-sonnet-5.5"]) }),
      getSecret: async (loginId) => {
        asked.push(loginId);
        return loginId === "provider-openrouter" ? { key: "legacy-field" } : undefined;
      },
      languageModel: () => {
        throw new Error("must not be called without a key");
      },
      localEmbedder: fakeEmbedder(),
    });
    const err = await gw.generate({ messages: [user("x")] }).catch((e: unknown) => e);
    expect((err as ModelUnavailableError).failures.map((f) => f.kind)).toEqual(["no-key", "no-key"]);
    expect(asked).toEqual(["provider-anthropic", "provider-openrouter"]);
  });

  test("a rejected key stays benched while it does not change (no fixed 5-minute retry)", async () => {
    const sonnet = scripted(SONNET, [apiError(401), textParts("never")]);
    const gpt = scripted(GPT, [textParts("fallback")]);
    const clock = manualClock();
    const { gw } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }), { getSecret: vaultOf({ anthropic: "old-key", openai: "k" }), now: clock.now });
    expect((await gw.generate({ messages: [user("x")] })).model).toBe(GPT);
    clock.advance(10 * 60_000);
    expect((await gw.generate({ messages: [user("x")] })).model).toBe(GPT);
    expect(sonnet.calls).toBe(1);
    expect((await gw.status()).find((s) => s.id === "anthropic")).toMatchObject({ state: "auth-failed", available: false });
  });

  test("the same gateway picks up a changed key at once", async () => {
    const keys: Record<string, string> = { anthropic: "old-key", openai: "k" };
    const sonnet = scripted(SONNET, [apiError(401), textParts("new key works")]);
    const gpt = scripted(GPT, [textParts("fallback")]);
    const { gw } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }), { getSecret: async (id) => (id === "provider-anthropic" ? { apiKey: keys.anthropic! } : id === "provider-openai" ? { apiKey: keys.openai! } : undefined) });
    expect((await gw.generate({ messages: [user("x")] })).model).toBe(GPT);
    expect(await gw.resolve("act")).toBe(GPT);
    keys.anthropic = "new-key";
    expect(await gw.resolve("act")).toBe(SONNET);
    expect((await gw.generate({ messages: [user("x")] })).text).toBe("new key works");
  });

  test("an unchanged rejected key is tried again after an hour (a 401 can be transient)", async () => {
    const sonnet = scripted(SONNET, [apiError(401), textParts("back")]);
    const clock = manualClock();
    const { gw } = gatewayWith({ [SONNET]: sonnet }, routing({ act: choice(SONNET) }), { now: clock.now });
    await expect(gw.generate({ messages: [user("x")] })).rejects.toBeInstanceOf(ModelUnavailableError);
    await expect(gw.generate({ messages: [user("x")] })).rejects.toMatchObject({ failures: [{ kind: "benched" }] });
    clock.advance(AUTH_RETRY_MS + 1);
    expect((await gw.generate({ messages: [user("x")] })).text).toBe("back");
  });

  test("a vault that throws for one provider makes only that candidate fail", async () => {
    const gpt = scripted(GPT, [textParts("ok")]);
    const { gw } = gatewayWith({ [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }), {
      getSecret: async (id) => {
        if (id === "provider-anthropic") throw new Error("vault entry for provider-anthropic cannot be decrypted");
        return { apiKey: "k" };
      },
    });
    expect((await gw.generate({ messages: [user("x")] })).model).toBe(GPT);
  });
});
