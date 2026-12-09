import { describe, expect, test } from "vitest";
import type { RoutingPolicy } from "@teambot/contracts";
import {
  BudgetExceededError,
  ModelStreamError,
  ModelUnavailableError,
  NoModelForRoleError,
  PausedForModel,
  RequiresDriverError,
  isPausedForModel,
  toolNameFor,
} from "../src/index.ts";
import { modelErrorCode } from "@teambot/contracts";
import { apiError, collect, fakeBudget, gatewayWith, manualClock, memoryBus, scripted, textParts, user } from "./helpers.ts";

const SONNET = "anthropic:claude-sonnet-5";
const GPT = "openai:gpt-5.4";
const HAIKU = "anthropic:claude-haiku-5-5";
const LOCAL = "ollama:qwen3.8-27b";

const routing = (roles: RoutingPolicy["roles"]): RoutingPolicy => ({ roles });
const choice = (primary: string, fallback: string[] = [], pause = false) => ({ primary, fallback, pauseInsteadOfWeakerFallback: pause });

describe("stream and generate", () => {
  test("streams text and finishes with usage, cost and the model used", async () => {
    const m = scripted(SONNET, [textParts("Hallo wereld, alles goed.", { input: 1_000_000, output: 100_000, cached: 200_000 })]);
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }));
    const chunks = await collect(gw.stream({ role: "act", messages: [user("hoi")] }));
    const text = chunks.flatMap((c) => (c.type === "text" ? [c.delta] : [])).join("");
    expect(text).toBe("Hallo wereld, alles goed.");
    const finish = chunks.at(-1);
    expect(finish?.type).toBe("finish");
    if (finish?.type !== "finish") return;
    expect(finish.model).toBe(SONNET);
    expect(finish.reason).toBe("stop");
    expect(finish.usage).toMatchObject({ inputTokens: 1_000_000, outputTokens: 100_000, cachedInputTokens: 200_000 });
    // claude-sonnet-5: $2 in, $0.2 cached, $10 out per million.
    expect(finish.usage.costUsd).toBeCloseTo(0.8 * 2 + 0.2 * 0.2 + 0.1 * 10, 6);
  });

  test("defaults to the act role and passes instructions, tools and settings to the model", async () => {
    const m = scripted(SONNET, [textParts("ok")]);
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }));
    await gw.generate({
      system: "Je bent een assistent.",
      messages: [{ role: "system", parts: [{ type: "text", text: "Context: test." }] }, user("hoi")],
      tools: [{ id: "mcp:gsc:query", description: "Search Console", inputSchema: { type: "object", properties: { q: { type: "string" } } } }],
      maxOutputTokens: 300,
      temperature: 0.2,
    });
    const call = m.model.doStreamCalls[0]!;
    expect(call.prompt[0]).toEqual({ role: "system", content: "Je bent een assistent.\n\nContext: test." });
    expect(call.maxOutputTokens).toBe(300);
    expect(call.temperature).toBe(0.2);
    const tool = call.tools?.[0];
    expect(tool?.type === "function" && tool.name).toMatch(/^mcp_gsc_query_[0-9a-f]{8}$/);
  });

  test("tool calls come back with the TeamBot tool id", async () => {
    const name = toolNameFor("mcp:gsc:query");
    const m = scripted(SONNET, [[
      { type: "stream-start", warnings: [] },
      { type: "tool-call", toolCallId: "call_1", toolName: name, input: JSON.stringify({ q: "seo" }) },
      { type: "finish", usage: { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } }, finishReason: { unified: "tool-calls", raw: "tool_use" } },
    ]]);
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }));
    const chunks = await collect(gw.stream({ messages: [user("zoek")], tools: [{ id: "mcp:gsc:query", description: "d", inputSchema: { type: "object", properties: { q: { type: "string" } } } }] }));
    expect(chunks[0]).toEqual({ type: "tool-call", callId: "call_1", toolId: "mcp:gsc:query", input: { q: "seo" } });
    expect(chunks.at(-1)).toMatchObject({ type: "finish", reason: "tool-calls" });
  });

  test("generate parses JSON when a responseSchema is given, also inside code fences", async () => {
    const m = scripted(SONNET, [textParts('```json\n{"verdict": "nothing-needed"}\n```')]);
    const { gw } = gatewayWith({ [SONNET]: m }, routing({ act: choice(SONNET) }));
    const out = await gw.generate({ messages: [user("check")], responseSchema: { type: "object", properties: { verdict: { type: "string" } } } });
    expect(out.json).toEqual({ verdict: "nothing-needed" });
    expect(m.model.doStreamCalls[0]!.responseFormat).toMatchObject({ type: "json" });
  });

  test("an explicit model is used as-is, without the role's fallback chain", async () => {
    const gpt = scripted(GPT, [apiError(503)]);
    const sonnet = scripted(SONNET, [textParts("x")]);
    const { gw } = gatewayWith({ [GPT]: gpt, [SONNET]: sonnet }, routing({ act: choice(SONNET) }));
    await expect(collect(gw.stream({ model: GPT, messages: [user("x")] }))).rejects.toBeInstanceOf(ModelUnavailableError);
    expect(sonnet.calls).toBe(0);
  });

  test("an agent's own ModelChoice (choice) overrides the role routing", async () => {
    const gpt = scripted(GPT, [textParts("van gpt")]);
    const sonnet = scripted(SONNET, [textParts("x")]);
    const { gw } = gatewayWith({ [GPT]: gpt, [SONNET]: sonnet }, routing({ act: choice(SONNET) }));
    const out = await gw.generate({ choice: choice(GPT), role: "act", messages: [user("x")] });
    expect(out.model).toBe(GPT);
    expect(sonnet.calls).toBe(0);
  });
});

describe("fallback chain", () => {
  test("rate limit on the primary moves to the fallback, publishes a notice and benches the primary", async () => {
    const { bus, events } = memoryBus();
    const sonnet = scripted(SONNET, [apiError(429, { "retry-after": "30" })]);
    const gpt = scripted(GPT, [textParts("fallback antwoord")]);
    const clock = manualClock();
    const { gw } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }), { events: bus, now: clock.now });
    const out = await gw.generate({ messages: [user("x")], agentId: "agt_test1", runId: "run_test1" });
    expect(out).toMatchObject({ text: "fallback antwoord", model: GPT });
    const notice = events.find((e) => e.type === "system");
    expect(notice).toMatchObject({ agentId: "agt_test1", runId: "run_test1", data: { level: "warn" } });

    await gw.generate({ messages: [user("again")] });
    expect(sonnet.calls).toBe(1);
    expect(await gw.resolve("act")).toBe(GPT);

    clock.advance(31_000);
    expect(await gw.resolve("act")).toBe(SONNET);
  });

  test.each([
    ["server error", apiError(529)],
    ["auth error", apiError(401)],
    ["network error", Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }) })],
  ])("%s falls back", async (_label, err) => {
    const sonnet = scripted(SONNET, [err]);
    const gpt = scripted(GPT, [textParts("ok")]);
    const { gw } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }));
    expect((await gw.generate({ messages: [user("x")] })).model).toBe(GPT);
  });

  test.each([
    ["Anthropic overloaded_error inside a 200 stream", { message: "Overloaded", type: "overloaded_error", statusCode: 529 }],
    ["OpenRouter error chunk with a numeric code", { code: 429, message: "Rate limit exceeded" }],
    ["OpenAI-style rate_limit_exceeded error chunk", { message: "slow down", type: "rate_limit_exceeded", code: "rate_limit_exceeded" }],
  ])("%s falls back before any output", async (_label, error) => {
    const sonnet = scripted(SONNET, [[{ type: "stream-start", warnings: [] }, { type: "error", error }]]);
    const gpt = scripted(GPT, [textParts("ok")]);
    const { gw } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }));
    expect((await gw.generate({ messages: [user("x")] })).model).toBe(GPT);
  });

  test("an unrecognised provider error object does not fall back and keeps the provider's message", async () => {
    const sonnet = scripted(SONNET, [[{ type: "stream-start", warnings: [] }, { type: "error", error: { message: "something odd", type: "mystery" } }]]);
    const gpt = scripted(GPT, [textParts("ok")]);
    const { gw } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }));
    const err = await gw.generate({ messages: [user("x")] }).catch((e: unknown) => e);
    expect(modelErrorCode(err)).toBe("model-unavailable");
    expect((err as ModelUnavailableError).failures).toEqual([{ model: SONNET, kind: "unknown", message: "something odd" }]);
    expect(((err as Error).cause as Error).message).toBe("something odd");
    expect(gpt.calls).toBe(0);
  });

  test("a timeout before the first chunk falls back", async () => {
    const hang = () => new ReadableStream({ start() {} });
    const sonnet = scripted(SONNET, [hang]);
    const gpt = scripted(GPT, [textParts("snel")]);
    const { gw } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }), { timeouts: { firstChunkMs: 50, chunkMs: 50 } });
    expect((await gw.generate({ messages: [user("x")] })).text).toBe("snel");
  });

  test("a rejected key benches the model, so later calls skip it quietly instead of failing and warning each time", async () => {
    const { bus, events } = memoryBus();
    const sonnet = scripted(SONNET, [apiError(401)]);
    const gpt = scripted(GPT, [textParts("ok")]);
    const { gw } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }), { events: bus });
    for (let i = 0; i < 3; i++) expect((await gw.generate({ messages: [user("x")] })).model).toBe(GPT);
    expect(sonnet.calls).toBe(1);
    expect(events.filter((e) => e.type === "system" && e.data.message.includes("key was refused")).length).toBe(1);
    expect((await gw.status()).find((s) => s.id === "anthropic")).toMatchObject({ available: false, state: "auth-failed" });
  });

  test("a bad request does not fall back (it would fail or cost money elsewhere too)", async () => {
    const sonnet = scripted(SONNET, [apiError(400)]);
    const gpt = scripted(GPT, [textParts("ok")]);
    const { gw } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }));
    const err = await gw.generate({ messages: [user("x")] }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "invalid-request", status: 400, model: SONNET, cause: { statusCode: 400 } });
    expect(gpt.calls).toBe(0);
  });

  test("a provider without an API key is skipped without a call", async () => {
    const xai = scripted("xai:grok-4.7", [textParts("never")]);
    const gpt = scripted(GPT, [textParts("ok")]);
    const { gw, seenAuth } = gatewayWith({ "xai:grok-4.7": xai, [GPT]: gpt }, routing({ act: choice("xai:grok-4.7", [GPT]) }));
    expect((await gw.generate({ messages: [user("x")] })).model).toBe(GPT);
    expect(xai.calls).toBe(0);
    expect(seenAuth.map((a) => a.ref)).toEqual([GPT]);
  });

  test("a failure after output was streamed is not retried elsewhere", async () => {
    const sonnet = scripted(SONNET, [[
      { type: "text-start", id: "t" },
      { type: "text-delta", id: "t", delta: "half an ans" },
      { type: "error", error: apiError(500) },
    ]]);
    const gpt = scripted(GPT, [textParts("ok")]);
    const { gw } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }));
    const seen: string[] = [];
    const err = await (async () => {
      for await (const c of gw.stream({ messages: [user("x")] })) if (c.type === "text") seen.push(c.delta);
    })().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelStreamError);
    expect(err).toMatchObject({ code: "model-stream-error", kind: "server", model: SONNET });
    expect(seen).toEqual(["half an ans"]);
    expect(gpt.calls).toBe(0);
  });

  test("a caller abort stops without falling back", async () => {
    const ctl = new AbortController();
    const sonnet = scripted(SONNET, [() => new ReadableStream({ start: () => ctl.abort() })]);
    const gpt = scripted(GPT, [textParts("ok")]);
    const { gw } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }));
    await expect(gw.generate({ messages: [user("x")], signal: ctl.signal })).rejects.toBeDefined();
    expect(gpt.calls).toBe(0);
  });

  test("when every candidate fails the error lists them all", async () => {
    const sonnet = scripted(SONNET, [apiError(429)]);
    const gpt = scripted(GPT, [apiError(503)]);
    const { gw } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }));
    const err = await gw.generate({ messages: [user("x")] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelUnavailableError);
    expect((err as ModelUnavailableError).failures.map((f) => [f.model, f.kind])).toEqual([[SONNET, "rate-limit"], [GPT, "server"]]);
    expect((err as ModelUnavailableError).retryAt).toBeDefined();
  });
});

describe("important work pauses instead of a weaker fallback", () => {
  test("throws PausedForModel and never calls the weaker model", async () => {
    const { bus, events } = memoryBus();
    const sonnet = scripted(SONNET, [apiError(429, { "retry-after": "120" })]);
    const haiku = scripted(HAIKU, [textParts("zwak")]);
    const { gw } = gatewayWith({ [SONNET]: sonnet, [HAIKU]: haiku }, routing({ plan: choice(SONNET, [HAIKU], true) }), { events: bus });
    const err = await gw.generate({ role: "plan", messages: [user("strategie")] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PausedForModel);
    expect(isPausedForModel(err)).toBe(true);
    expect(modelErrorCode(err)).toBe("paused-for-model");
    expect(err).toMatchObject({ model: SONNET, role: "plan", reason: "rate-limit" });
    expect((err as PausedForModel).retryAt).toBeDefined();
    expect(haiku.calls).toBe(0);
    expect(events.some((e) => e.type === "system" && e.data.message.includes("paused"))).toBe(true);
    await expect(gw.resolve("plan")).rejects.toBeInstanceOf(PausedForModel);
  });

  test("the same model through another route is not weaker", async () => {
    const sonnet = scripted(SONNET, [apiError(503)]);
    const viaRouter = scripted("openrouter:anthropic/claude-sonnet-5", [textParts("zelfde model")]);
    const { gw } = gatewayWith({ [SONNET]: sonnet, "openrouter:anthropic/claude-sonnet-5": viaRouter }, routing({ plan: choice(SONNET, ["openrouter:anthropic/claude-sonnet-5", HAIKU], true) }));
    expect((await gw.generate({ role: "plan", messages: [user("x")] })).model).toBe("openrouter:anthropic/claude-sonnet-5");
  });

  test("a missing key on the primary also pauses", async () => {
    const haiku = scripted(HAIKU, [textParts("zwak")]);
    const { gw } = gatewayWith({ [HAIKU]: haiku }, routing({ critic: choice("google:gemini-2.5-pro", [HAIKU], true) }));
    await expect(gw.generate({ role: "critic", messages: [user("x")] })).rejects.toMatchObject({ reason: "no-key" });
    expect(haiku.calls).toBe(0);
  });
});

describe("cheap and background roles never borrow the expensive model", () => {
  test("an unconfigured cheap role fails instead of running on the act model", async () => {
    const sonnet = scripted(SONNET, [textParts("duur")]);
    const { gw } = gatewayWith({ [SONNET]: sonnet }, routing({ act: choice(SONNET), plan: choice(SONNET) }));
    for (const role of ["cheap", "local"] as const) {
      await expect(gw.generate({ role, messages: [user("titel")] })).rejects.toBeInstanceOf(NoModelForRoleError);
      await expect(gw.resolve(role)).rejects.toBeInstanceOf(NoModelForRoleError);
    }
    expect(sonnet.calls).toBe(0);
  });

  test("a failing cheap model with no configured fallback does nothing more", async () => {
    const local = scripted(LOCAL, [Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } })]);
    const sonnet = scripted(SONNET, [textParts("duur")]);
    const { gw } = gatewayWith({ [LOCAL]: local, [SONNET]: sonnet }, routing({ cheap: choice(LOCAL), act: choice(SONNET) }));
    await expect(gw.generate({ role: "cheap", messages: [user("x")] })).rejects.toBeInstanceOf(ModelUnavailableError);
    expect(sonnet.calls).toBe(0);
  });

  test("plan and act share a model when only one is configured; critic borrows plan", async () => {
    const { gw } = gatewayWith({}, routing({ act: choice(SONNET) }));
    expect(await gw.resolve("plan")).toBe(SONNET);
    expect(await gw.resolve("critic")).toBe(SONNET);
    await expect(gw.resolve("vision")).rejects.toBeInstanceOf(NoModelForRoleError);
  });
});

describe("drivers, budget, keys", () => {
  test("cli/acp refs resolve but are not executed here", async () => {
    const { gw } = gatewayWith({}, routing({ act: choice("cli:claude-code") }));
    expect(await gw.resolve("act")).toBe("cli:claude-code");
    await expect(gw.generate({ messages: [user("x")] })).rejects.toBeInstanceOf(RequiresDriverError);
  });

  test("a fallback to a CLI driver surfaces as RequiresDriverError for the engine", async () => {
    const sonnet = scripted(SONNET, [apiError(429)]);
    const { gw } = gatewayWith({ [SONNET]: sonnet }, routing({ act: choice(SONNET, ["acp:gemini"]) }));
    await expect(gw.generate({ messages: [user("x")] })).rejects.toMatchObject({ model: "acp:gemini" });
  });

  test("budget: a blocked agent makes no call; usage is recorded per agent and run", async () => {
    const sonnet = scripted(SONNET, [textParts("ok", { input: 100, output: 50 })]);
    const blocked = fakeBudget(false);
    const { gw: g1 } = gatewayWith({ [SONNET]: sonnet }, routing({ act: choice(SONNET) }), { budget: blocked });
    const refused = await g1.generate({ messages: [user("x")], agentId: "agt_test1" }).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(BudgetExceededError);
    expect(refused).toMatchObject({ code: "budget-exceeded", status: 429, model: SONNET, role: "act" });
    expect(sonnet.calls).toBe(0);

    const open = fakeBudget(true);
    const { gw: g2 } = gatewayWith({ [SONNET]: sonnet }, routing({ act: choice(SONNET) }), { budget: open });
    await g2.generate({ messages: [user("x")], agentId: "agt_test1", runId: "run_test1" });
    expect(open.records).toEqual([{ agentId: "agt_test1", runId: "run_test1", usage: expect.objectContaining({ inputTokens: 100, outputTokens: 50 }) }]);
    expect(open.records[0]!.usage.costUsd).toBeGreaterThan(0);
  });

  test("API keys reach the provider client but never an event", async () => {
    const { bus, events } = memoryBus();
    const sonnet = scripted(SONNET, [apiError(401)]);
    const gpt = scripted(GPT, [textParts("ok")]);
    const { gw, seenAuth } = gatewayWith({ [SONNET]: sonnet, [GPT]: gpt }, routing({ act: choice(SONNET, [GPT]) }), { events: bus });
    await gw.generate({ messages: [user("x")] });
    expect(seenAuth).toEqual([{ ref: SONNET, apiKey: "sk-ant-test-secret" }, { ref: GPT, apiKey: "sk-openai-test-secret" }]);
    expect(JSON.stringify(events)).not.toContain("test-secret");
  });

  test("local models cost nothing and unknown prices warn once", async () => {
    const { bus, events } = memoryBus();
    const local = scripted(LOCAL, [textParts("lokaal"), textParts("lokaal")]);
    const odd = scripted("openai:gpt-unknown-9", [textParts("x"), textParts("x")]);
    const { gw } = gatewayWith({ [LOCAL]: local, "openai:gpt-unknown-9": odd }, routing({ local: choice(LOCAL), act: choice("openai:gpt-unknown-9") }), { events: bus });
    expect((await gw.generate({ role: "local", messages: [user("x")] })).usage.costUsd).toBe(0);
    await gw.generate({ messages: [user("x")] });
    await gw.generate({ messages: [user("x")] });
    expect(events.filter((e) => e.type === "system" && e.data.message.includes("No price is known")).length).toBe(1);
  });
});
