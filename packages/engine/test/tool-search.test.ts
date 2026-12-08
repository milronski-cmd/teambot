import { describe, expect, it } from "vitest";
import type { GenerateRequest } from "@teambot/contracts";
import { buildCatalog, searchCatalog, tokenize } from "../src/index.ts";
import { LoopGuard } from "../src/loop-guard.ts";
import { callTool, FakeGate, harness, lastToolResult, makeAgent, say, tool } from "./fakes.ts";

const catalogTools = [
  tool("mcp:gmail:send_email", { description: "Send an email message from the connected Gmail account.", source: "mcp:gmail", deferred: true, inputSchema: { type: "object", properties: { to: { type: "string" }, subject: { type: "string" } } } }),
  tool("mcp:gmail:search_messages", { description: "Search messages in the Gmail inbox.", source: "mcp:gmail", deferred: true }),
  tool("mcp:incident:create_incident", { description: "Create an incident and send an email alert to the on-call team.", source: "mcp:incident", deferred: true }),
  tool("mcp:gsc:query_search_analytics", { description: "Query Google Search Console clicks, impressions, CTR and positions per page or query.", source: "mcp:gsc", deferred: true }),
  tool("mcp:github:create_issue", { description: "Create an issue in a GitHub repository.", source: "mcp:github", deferred: true }),
  tool("mcp:mailchimp:create_campaign", { description: "Create an email campaign for a mailing list.", source: "mcp:mailchimp", deferred: true }),
  tool("mcp:slack:send_message", { description: "Send a message to a Slack channel.", source: "mcp:slack", deferred: true }),
];

describe("BM25 tool search", () => {
  const catalog = buildCatalog(catalogTools);

  it("tokenizes ids, camelCase and plurals consistently", () => {
    expect(tokenize("create_issue")).toEqual(tokenize("creating issues"));
    expect(tokenize("searchMessages")).toEqual(["search", "messag"]);
    expect(tokenize("pages")).toEqual(tokenize("page"));
  });

  it("ranks the tool that carries the intent word first", () => {
    expect(searchCatalog(catalog, "gmail send email").map((e) => e.id)[0]).toBe("mcp:gmail:send_email");
    expect(searchCatalog(catalog, "search console clicks").map((e) => e.id)).toEqual(["mcp:gsc:query_search_analytics"]);
    expect(searchCatalog(catalog, "github issues").map((e) => e.id)).toEqual(["mcp:github:create_issue"]);
  });

  it("does not fill results with tools that only share a common word", () => {
    expect(searchCatalog(catalog, "send email gmail").map((e) => e.id)).not.toContain("mcp:incident:create_incident");
  });

  it("returns nothing for words no tool carries, and exact ids first", () => {
    expect(searchCatalog(catalog, "kubernetes pods")).toEqual([]);
    expect(searchCatalog(catalog, "mcp:github:create_issue")[0]?.id).toBe("mcp:github:create_issue");
    expect(searchCatalog(catalog, "")).toEqual([]);
  });
});

describe("deferred tools through the bridge", () => {
  function gateWithCatalog() {
    const gate = new FakeGate();
    for (const d of catalogTools) gate.register(d, async (input) => ({ ran: d.id, input }));
    gate.register(tool("direct_tool"), async () => "direct");
    return gate;
  }

  it("offers bridge tools with a listing instead of deferred tools", async () => {
    const h = harness([say("ok")], { tools: gateWithCatalog() });
    await h.runtime.run({ agent: makeAgent(), input: "x" });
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

  it("searches, describes and calls deferred tools; real calls go through the gate", async () => {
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
    const run = await h.runtime.run({ agent: makeAgent(), input: "mail a@b.nl" });
    const search = lastToolResult(h.model.requests[1] as GenerateRequest) as { results: { matches: string[] }[] };
    expect(search.results[0]?.matches[0]).toBe("mcp:gmail:send_email");
    const describe_ = lastToolResult(h.model.requests[2] as GenerateRequest) as { tools: Record<string, { inputSchema: unknown }>; unknown: string[] };
    expect(describe_.tools["mcp:gmail:send_email"]?.inputSchema).toMatchObject({ properties: { to: { type: "string" } } });
    expect(describe_.unknown).toEqual(["nope"]);
    const called = lastToolResult(h.model.requests[3] as GenerateRequest) as { results: { ok: boolean }[] };
    expect(called.results.map((r) => r.ok)).toEqual([true, false]);
    expect(gate.calls.map((c) => c.toolId)).toEqual(["mcp:gmail:send_email"]);
    expect(gate.calls[0]?.input).toEqual({ to: "a@b.nl", subject: "Hi" });
    const traced = h.events.filter((e) => e.type === "run.tool.call" && e.runId === run.id).map((e) => (e.type === "run.tool.call" ? e.data.toolId : ""));
    expect(traced).toEqual(["tool_search", "tool_describe", "mcp:gmail:send_email"]);
  });

  it("accepts a direct call to a deferred tool the agent may use", async () => {
    const gate = gateWithCatalog();
    const h = harness([callTool("mcp:github:create_issue", { title: "bug" }), say("ok")], { tools: gate });
    await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(gate.calls.map((c) => c.toolId)).toEqual(["mcp:github:create_issue"]);
  });

  it("does not let tool_call reach tools outside the agent's access", async () => {
    const gate = gateWithCatalog();
    const h = harness([callTool("tool_call", { calls: [{ name: "mcp:github:create_issue", arguments: {} }] }), say("ok")], { tools: gate });
    await h.runtime.run({ agent: makeAgent({ access: { tools: ["mcp:gmail:send_email"] } }), input: "x" });
    expect(gate.calls).toHaveLength(0);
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

  it("stops the same input after the hard limit even when results change", () => {
    const g = new LoopGuard(3, 4);
    for (let i = 0; i < 4; i++) expect(g.beforeCall("poll", { id: 1 }).kind).toBe("ok");
    expect(g.beforeCall("poll", { id: 1 })).toMatchObject({ kind: "loop", why: "same-input" });
  });
});
