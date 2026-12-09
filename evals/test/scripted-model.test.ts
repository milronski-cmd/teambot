import { describe, expect, it } from "vitest";
import type { ChatMessage, GenerateChunk, GenerateRequest } from "@teambot/contracts";
import { conceptEmbed, cosine, isPlatformTool, RecordingModelGateway, ScriptedModelGateway, toolMatches } from "../src/index.ts";
import { CONCEPTS } from "../src/scenarios/common.ts";

const user = (text: string) => ({ role: "user" as const, parts: [{ type: "text" as const, text }] });

async function collect(it: AsyncIterable<GenerateChunk>): Promise<GenerateChunk[]> {
  const out: GenerateChunk[] = [];
  for await (const c of it) out.push(c);
  return out;
}

describe("ScriptedModelGateway", () => {
  it("answers ordered rules once each and resolves tool ids against the offered tools (MCP namespaces too)", async () => {
    const m = new ScriptedModelGateway({
      script: {
        rules: [
          { id: "first", when: { agent: "agt_chief", fresh: true }, respond: { toolCalls: [{ tool: "seo_keyword_volume", input: { keywords: ["x"] } }] } },
          { id: "second", when: { agent: "agt_chief", afterTool: "seo_keyword_volume" }, respond: { toolCalls: [{ tool: "task_report", input: { outcome: "succeeded" } }] } },
        ],
      },
    });
    const tools = [{ id: "seo_keyword_volume", description: "", inputSchema: {} }, { id: "mcp:teambot:task_report", description: "", inputSchema: {} }];
    const first = await collect(m.stream({ role: "act", agentId: "agt_chief", messages: [user("go")], tools }));
    expect(first.find((c) => c.type === "tool-call")).toMatchObject({ toolId: "seo_keyword_volume" });
    expect(first.at(-1)).toMatchObject({ type: "finish", reason: "tool-calls" });

    const req: GenerateRequest = {
      role: "act",
      agentId: "agt_chief",
      tools,
      messages: [user("go"), { role: "tool", parts: [{ type: "tool-result", callId: "c1", toolId: "seo_keyword_volume", output: {} }] }],
    };
    const second = await collect(m.stream(req));
    expect(second.find((c) => c.type === "tool-call")).toMatchObject({ toolId: "mcp:teambot:task_report" });
    await expect(collect(m.stream(req))).rejects.toThrow(/no rule/);
    expect(m.unmatched()).toHaveLength(1);
    expect(m.calls().map((c) => c.rule ?? "miss")).toEqual(["first", "second", "miss"]);
  });

  it("reports the model a request names (choice > model > role), as the gateway would", async () => {
    const m = new ScriptedModelGateway({ script: { rules: [{ when: {}, times: 0, respond: { text: "ok" } }] } });
    expect((await m.generate({ model: "other:critic", role: "critic", messages: [user("x")] })).model).toBe("other:critic");
    expect((await m.generate({ choice: { primary: "role:plan", fallback: [], pauseInsteadOfWeakerFallback: false }, messages: [user("x")] })).model).toBe("scripted:plan");
    expect((await m.generate({ role: "cheap", messages: [user("x")] })).model).toBe("scripted:cheap");
  });

  it("matches on role and response-schema keys and returns parsed JSON from generate", async () => {
    const m = new ScriptedModelGateway({
      script: { rules: [{ when: { role: "critic", schemaKeys: ["strongestCounterArgument"] }, times: 0, respond: { json: { verdict: "agree" } } }] },
    });
    const schema = { type: "object", properties: { strongestCounterArgument: { type: "string" }, verdict: { type: "string" } } };
    const res = await m.generate({ role: "critic", messages: [user("x")], responseSchema: schema });
    expect(res.json).toEqual({ verdict: "agree" });
    expect(res.model).toBe("scripted-critic:critic");
    await expect(m.generate({ role: "plan", messages: [user("x")], responseSchema: schema })).rejects.toThrow();
    expect((await m.generate({ role: "critic", messages: [user("y")], responseSchema: schema })).json).toEqual({ verdict: "agree" });
  });

  it("can stop quietly instead of throwing on an unmatched request", async () => {
    const m = new ScriptedModelGateway({ script: { onUnmatched: "stop" } });
    const chunks = await collect(m.stream({ role: "act", messages: [user("hallo")] }));
    expect(chunks).toEqual([expect.objectContaining({ type: "finish", reason: "stop" })]);
    expect(m.unmatched()).toHaveLength(1);
  });

  it("resolves references in responses at answer time", async () => {
    const m = new ScriptedModelGateway({
      script: { rules: [{ when: { lastUser: "wie" }, respond: { json: { owner: "@agent:seo" } } }] },
      resolve: (v) => JSON.parse(JSON.stringify(v).replaceAll("@agent:seo", "agt_seo")),
    });
    expect((await m.generate({ messages: [user("Wie doet het?")] })).json).toEqual({ owner: "agt_seo" });
  });

  it("embeds Dutch and English texts about the same concept close together", async () => {
    const m = new ScriptedModelGateway({ script: { concepts: CONCEPTS } });
    const { vectors, model } = await m.embed(["Zoekvolume 'warmtepomp kopen' is 2.400 per maand", "monthly search volume for buying a heat pump", "Wat is het weer morgen in Utrecht?"]);
    const [nl, en, other] = vectors;
    expect(model).toBeTruthy();
    expect(cosine(nl!, en!)).toBeGreaterThan(0.6);
    expect(cosine(nl!, other!)).toBeLessThan(0.2);
    expect(conceptEmbed("", {})).toHaveLength(384);
  });
});

describe("toolMatches", () => {
  it("matches exact ids and namespaced MCP ids, nothing else", () => {
    expect(toolMatches("task_report", "task_report")).toBe(true);
    expect(toolMatches("task_report", "mcp:teambot:task_report")).toBe(true);
    expect(toolMatches("gsc_query", "mcp:gsc:gsc_query")).toBe(true);
    expect(toolMatches("gsc_query", "gsc_query_v2")).toBe(false);
    expect(toolMatches("@finish", "task_report")).toBe(false);
  });

  it("tells platform tools (PLATFORM_TOOLS and the engine bridge) from work tools", () => {
    for (const id of ["task_report", "council_deliberate", "change_propose", "skill_load", "mcp:teambot:memory_search", "tool_call"]) expect(isPlatformTool(id), id).toBe(true);
    for (const id of ["gsc_query", "mcp:gsc:gsc_query", "delegate_task"]) expect(isPlatformTool(id), id).toBe(false);
  });
});

describe("request-time references", () => {
  const call = (callId: string, toolId: string): ChatMessage[] => [
    { role: "assistant", parts: [{ type: "tool-call", callId, toolId, input: {} }] },
    { role: "tool", parts: [{ type: "tool-result", callId, toolId, output: {} }] },
  ];

  it("cites the newest call of a tool by its id (@call:) and a listed item by its number (@index:)", async () => {
    const m = new ScriptedModelGateway({
      script: {
        rules: [
          { when: { afterTool: "gsc_query" }, respond: { toolCalls: [{ tool: "task_report", input: { evidence: [{ source: { kind: "tool", ref: "@call:gsc_query" } }] } }] } },
          { when: { schemaKeys: ["verdicts"] }, respond: { json: { verdicts: [{ index: "@index:9 tot 17", relation: "updates" }] } } },
        ],
      },
    });
    const chunks = await collect(m.stream({ role: "act", messages: [user("x"), ...call("call_old", "gsc_query"), ...call("call_new", "mcp:gsc:gsc_query")], tools: [{ id: "task_report", description: "", inputSchema: {} }] }));
    const tc = chunks.find((c) => c.type === "tool-call");
    expect(tc).toMatchObject({ toolId: "task_report", input: { evidence: [{ source: { ref: "call_new" } }] } });
    const res = await m.generate({
      messages: [user("NEW: open op zaterdag\n\nEXISTING:\n1. Hosting bij TransIP\n2. Open van 9 tot 17 uur")],
      responseSchema: { type: "object", properties: { verdicts: { type: "array" } } },
    });
    expect(res.json).toEqual({ verdicts: [{ index: 2, relation: "updates" }] });
    expect(m.unmatched()).toEqual([]);
  });

  it("lists a reference it cannot resolve as unmatched", async () => {
    const m = new ScriptedModelGateway({ script: { rules: [{ when: {}, respond: { json: { ref: "@call:gsc_query" } } }] } });
    await m.generate({ messages: [user("x")] });
    expect(m.unmatched()[0]).toMatch(/@call:gsc_query/);
  });
});

describe("RecordingModelGateway", () => {
  it("records usage and errors of the wrapped gateway", async () => {
    const inner = new ScriptedModelGateway({ script: { rules: [{ when: { role: "act" }, respond: { text: "ok" } }] } });
    const rec = new RecordingModelGateway({ inner });
    await collect(rec.stream({ role: "act", agentId: "agt_a", messages: [user("hoi")] }));
    await expect(rec.generate({ role: "plan", messages: [user("x")] })).rejects.toThrow();
    const calls = rec.calls();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ kind: "stream", role: "act", agentId: "agt_a", model: "scripted:act" });
    expect(calls[0]!.usage.outputTokens).toBeGreaterThan(0);
    expect(calls[1]!.error).toBeTruthy();
  });

  it("records a stream the consumer stops early", async () => {
    const inner = new ScriptedModelGateway({ script: { rules: [{ when: { role: "act" }, respond: { text: "a longer answer" } }] } });
    const rec = new RecordingModelGateway({ inner });
    for await (const chunk of rec.stream({ role: "act", messages: [user("hoi")] })) if (chunk.type === "text") break;
    expect(rec.calls()).toHaveLength(1);
    expect(rec.calls()[0]).toMatchObject({ kind: "stream", role: "act" });
  });
});
