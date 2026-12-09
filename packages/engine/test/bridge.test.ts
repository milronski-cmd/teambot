import { describe, expect, it } from "vitest";
import type { ChatMessage, GenerateRequest } from "@teambot/contracts";
import { compactMessages, messagesSize, sanitizeTranscript } from "../src/compaction.ts";
import { LoopGuard } from "../src/loop-guard.ts";
import { toolListing } from "../src/tools.ts";
import { callTool, FakeGate, harness, lastToolResult, makeAgent, makeTask, say, tool } from "./fakes.ts";

const catalogTools = [
  tool("mcp:gmail:send_email", { description: "Send an email message from the connected Gmail account.", source: "mcp:gmail", deferred: true, action: "message-people", inputSchema: { type: "object", properties: { to: { type: "string" }, subject: { type: "string" } } } }),
  tool("mcp:gmail:search_messages", { description: "Search messages in the Gmail inbox.", source: "mcp:gmail", deferred: true }),
  tool("mcp:gsc:query_search_analytics", { description: "Query Google Search Console clicks, impressions, CTR and positions.", source: "mcp:gsc", deferred: true }),
  tool("mcp:github:create_issue", { description: "Create an issue in a GitHub repository.", source: "mcp:github", deferred: true, action: "write" }),
];

describe("deferred tools through the bridge", () => {
  function gateWithCatalog() {
    const gate = new FakeGate();
    for (const d of catalogTools) gate.register(d, async (input) => ({ ran: d.id, input }));
    gate.register(tool("direct_tool"), async () => "direct");
    return gate;
  }

  it("offers bridge tools with a listing instead of deferred tools", async () => {
    const h = harness([say("ok")], { tools: gateWithCatalog() });
    await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    const tools = (h.model.requests[0] as GenerateRequest).tools ?? [];
    const ids = tools.map((t) => t.id);
    expect(ids).toContain("direct_tool");
    expect(ids).toEqual(expect.arrayContaining(["tool_search", "tool_describe", "tool_call"]));
    expect(ids).not.toContain("mcp:gmail:send_email");
    expect(tools.find((t) => t.id === "tool_search")?.description).toContain("- mcp:gmail:send_email: Send an email message from the connected Gmail account.");
  });

  it("does not offer the bridge when nothing is deferred", async () => {
    const h = harness([say("ok")]);
    await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect((h.model.requests[0] as GenerateRequest).tools?.map((t) => t.id)).not.toContain("tool_search");
  });

  it("searches with ToolGate.search, describes and calls deferred tools through the gate with call ids", async () => {
    const gate = gateWithCatalog();
    const h = harness(
      [
        callTool("tool_search", { queries: ["gmail send email"] }),
        callTool("tool_describe", { names: ["mcp:gmail:send_email", "nope"] }),
        callTool("tool_call", { calls: [{ name: "mcp:gmail:send_email", arguments: { to: "a@b.nl", subject: "Hi" } }, { name: "unknown_tool", arguments: {} }] }),
        say("sent"),
      ],
      { tools: gate },
    );
    await h.runtime.run({ agent: makeAgent(), input: "mail a@b.nl", task: makeTask() });
    expect(gate.searches).toEqual(["gmail send email"]);
    const search = lastToolResult(h.model.requests[1] as GenerateRequest) as { results: { matches: string[] }[]; totalAvailable: number };
    expect(search.results[0]?.matches[0]).toBe("mcp:gmail:send_email");
    expect(search.totalAvailable).toBe(4);
    const describe_ = lastToolResult(h.model.requests[2] as GenerateRequest) as { tools: Record<string, { inputSchema: unknown }>; unknown: string[] };
    expect(describe_.tools["mcp:gmail:send_email"]?.inputSchema).toMatchObject({ properties: { to: { type: "string" } } });
    expect(describe_.unknown).toEqual(["nope"]);
    const called = lastToolResult(h.model.requests[3] as GenerateRequest) as { results: { ok: boolean; callId?: string }[] };
    expect(called.results.map((r) => r.ok)).toEqual([true, false]);
    expect(called.results[0]?.callId).toBe(gate.calls[0]?.id);
    expect(gate.calls.map((c) => c.toolId)).toEqual(["mcp:gmail:send_email", "unknown_tool"]);
    expect(gate.calls[0]?.input).toEqual({ to: "a@b.nl", subject: "Hi" });
    expect(h.events.some((e) => e.type === "run.tool.call")).toBe(false);
  });

  it("accepts a direct call to a deferred tool the agent may use", async () => {
    const gate = gateWithCatalog();
    const h = harness([callTool("mcp:github:create_issue", { title: "bug" }), say("ok")], { tools: gate });
    await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(gate.calls.map((c) => c.toolId)).toEqual(["mcp:github:create_issue"]);
  });

  it("does not let tool_search show, or tool_call run, tools outside the agent's access (the gate refuses and records)", async () => {
    const gate = gateWithCatalog();
    gate.search = () => catalogTools;
    let ran = 0;
    gate.register(catalogTools[3]!, async () => ++ran);
    const h = harness(
      [callTool("tool_search", { queries: "issue" }), callTool("tool_call", { calls: [{ name: "mcp:github:create_issue", arguments: {} }] }), say("ok")],
      { tools: gate },
    );
    await h.runtime.run({ agent: makeAgent({ access: { tools: ["mcp:gmail:send_email"] } }), input: "x", task: makeTask() });
    const search = lastToolResult(h.model.requests[1] as GenerateRequest) as { results: { matches: string[] }[] };
    expect(search.results[0]?.matches).toEqual(["mcp:gmail:send_email"]);
    const called = lastToolResult(h.model.requests[2] as GenerateRequest) as { results: { ok: boolean; error?: unknown }[] };
    expect(called.results).toMatchObject([{ ok: false, error: { error: "no access", gate: "denied" } }]);
    expect(gate.calls.map((c) => c.toolId)).toEqual(["mcp:github:create_issue"]);
    expect(ran).toBe(0);
  });

  it("lists by first sentence, then ids, then counts per source within the budget", () => {
    expect(toolListing(catalogTools, 10_000).split("\n")).toHaveLength(4);
    expect(toolListing(catalogTools, 150)).toBe(catalogTools.map((t) => t.id).join(", "));
    expect(toolListing(catalogTools, 40)).toBe("- mcp:gmail: 2 tools\n- mcp:gsc: 1 tools\n- mcp:github: 1 tools");
  });
});

describe("loop guard", () => {
  it("warns one repetition before the limit and stops at the limit", () => {
    const g = new LoopGuard(3, 6);
    expect(g.afterCall("t", { a: 1 }, "same").kind).toBe("ok");
    expect(g.afterCall("t", { a: 1 }, "same")).toEqual({ kind: "warn", count: 2 });
    expect(g.afterCall("t", { a: 1 }, "same")).toMatchObject({ kind: "loop", why: "same-result" });
  });

  it("treats key order as the same input and different inputs as different", () => {
    const g = new LoopGuard(2, 6);
    g.afterCall("t", { a: 1, b: 2 }, "r");
    expect(g.afterCall("t", { b: 2, a: 1 }, "r").kind).toBe("loop");
    expect(g.afterCall("t", { a: 2 }, "r").kind).toBe("ok");
  });

  it("stops the same input on the limit-th call even when results change", () => {
    const g = new LoopGuard(3, 6);
    for (let i = 0; i < 5; i++) expect(g.beforeCall("poll", { id: 1 }).kind).toBe("ok");
    expect(g.beforeCall("poll", { id: 1 })).toMatchObject({ kind: "loop", why: "same-input", count: 6 });
  });

  it("keeps the same-input limit above the same-result limit", () => {
    const g = new LoopGuard(3, 3);
    for (let i = 0; i < 3; i++) expect(g.beforeCall("t", {}).kind).toBe("ok");
    expect(g.beforeCall("t", {}).kind).toBe("loop");
  });
});

describe("compaction", () => {
  const big = (n: number) => "y".repeat(n);
  const conversation = (): ChatMessage[] => [
    { role: "user", parts: [{ type: "text", text: "old question" }] },
    { role: "assistant", parts: [{ type: "text", text: big(3000) }] },
    { role: "user", parts: [{ type: "text", text: "current input" }] },
    { role: "assistant", parts: [{ type: "tool-call", callId: "c1", toolId: "fetch", input: {} }] },
    { role: "tool", parts: [{ type: "tool-result", callId: "c1", toolId: "fetch", output: big(4000) }] },
    { role: "assistant", parts: [{ type: "tool-call", callId: "c2", toolId: "fetch", input: {} }] },
    { role: "tool", parts: [{ type: "tool-result", callId: "c2", toolId: "fetch", output: big(4000) }] },
  ];

  it("leaves small conversations alone", () => {
    const msgs = conversation();
    expect(compactMessages(msgs, { maxChars: 100_000, keepRecentToolResults: 1, inputIndex: 2 })).toEqual({ messages: msgs, compacted: false });
  });

  it("elides old tool outputs first and never touches the recent ones", () => {
    const msgs = conversation();
    const { messages } = compactMessages(msgs, { maxChars: 8000, keepRecentToolResults: 1, inputIndex: 2 });
    const outputs = messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-result" ? [String(p.output)] : [])));
    expect(outputs[0]).toContain("[elided: earlier output of fetch, 4000 characters");
    expect(outputs[1]).toBe(big(4000));
    expect(messages).toHaveLength(7);
    expect(msgs[4]?.parts[0]).toMatchObject({ output: big(4000) });
  });

  it("then shortens old long texts, then drops old history but keeps the input and pairs intact", () => {
    const { messages } = compactMessages(conversation(), { maxChars: 4500, keepRecentToolResults: 1, inputIndex: 2 });
    expect(messagesSize(messages)).toBeLessThanOrEqual(4500 + 200);
    expect(messages[0]?.parts[0]).toMatchObject({ type: "text", text: expect.stringContaining("left out to fit") });
    expect(messages[0]?.parts[1]).toMatchObject({ type: "text", text: "current input" });
    const calls = messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-call" ? [p.callId] : [])));
    const results = messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-result" ? [p.callId] : [])));
    expect(calls).toEqual(results);
  });

  it("sanitizes a transcript that ended mid-step", () => {
    const msgs: ChatMessage[] = [
      { role: "user", parts: [{ type: "text", text: "q" }] },
      { role: "assistant", parts: [{ type: "text", text: "checking" }, { type: "tool-call", callId: "c1", toolId: "fetch", input: {} }] },
    ];
    expect(sanitizeTranscript(msgs)).toEqual([
      { role: "user", parts: [{ type: "text", text: "q" }] },
      { role: "assistant", parts: [{ type: "text", text: "checking" }] },
    ]);
  });
});
