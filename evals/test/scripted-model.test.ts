import { describe, expect, it } from "vitest";
import type { GenerateChunk, GenerateRequest } from "@teambot/contracts";
import { conceptEmbed, cosine, RecordingModelGateway, ScriptedModelGateway, toolMatches } from "../src/index.ts";
import { CONCEPTS } from "../src/scenarios/common.ts";

const user = (text: string) => ({ role: "user" as const, parts: [{ type: "text" as const, text }] });

async function collect(it: AsyncIterable<GenerateChunk>): Promise<GenerateChunk[]> {
  const out: GenerateChunk[] = [];
  for await (const c of it) out.push(c);
  return out;
}

describe("ScriptedModelGateway", () => {
  it("answers ordered rules once each and resolves tool aliases against the offered tools", async () => {
    const m = new ScriptedModelGateway({
      script: {
        rules: [
          { id: "first", when: { agent: "agt_chief", fresh: true }, respond: { toolCalls: [{ tool: "seo_keyword_volume", input: { keywords: ["x"] } }] } },
          { id: "second", when: { agent: "agt_chief", afterTool: "seo_keyword_volume" }, respond: { toolCalls: [{ tool: "@finish", input: { outcome: "succeeded" } }] } },
        ],
      },
    });
    const tools = [{ id: "seo_keyword_volume", description: "", inputSchema: {} }, { id: "complete_task", description: "", inputSchema: {} }];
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
    expect(second.find((c) => c.type === "tool-call")).toMatchObject({ toolId: "complete_task" });
    await expect(collect(m.stream(req))).rejects.toThrow(/no rule/);
    expect(m.unmatched()).toHaveLength(1);
    expect(m.calls().map((c) => c.rule ?? "miss")).toEqual(["first", "second", "miss"]);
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
    const [nl, en, other] = await m.embed(["Zoekvolume 'warmtepomp kopen' is 2.400 per maand", "monthly search volume for buying a heat pump", "Wat is het weer morgen in Utrecht?"]);
    expect(cosine(nl!, en!)).toBeGreaterThan(0.6);
    expect(cosine(nl!, other!)).toBeLessThan(0.2);
    expect(conceptEmbed("", {})).toHaveLength(384);
  });
});

describe("toolMatches", () => {
  it("matches aliases, exact ids and namespaced MCP ids", () => {
    expect(toolMatches("@delegate", "delegate_task")).toBe(true);
    expect(toolMatches("@delegate", "mcp:teambot:assign_task")).toBe(true);
    expect(toolMatches("gsc_query", "mcp:gsc:gsc_query")).toBe(true);
    expect(toolMatches("gsc_query", "gsc_query_v2")).toBe(false);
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
