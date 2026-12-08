import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { ToolDescriptor } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { createMcpHub, mcpToolName, type TeamBotMcpHub } from "../src/index.ts";
import { FakeGate, makeAgent } from "./helpers.ts";

const hubs: TeamBotMcpHub[] = [];
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => {})));
  await Promise.all(hubs.splice(0).map((h) => h.close()));
});

const desc = (id: string, extra: Partial<ToolDescriptor> = {}): ToolDescriptor => ({
  id, name: id, description: `${id} does things`, inputSchema: { type: "object", properties: { q: { type: "string" } } },
  capabilities: [], action: "read", source: "core", requiresChangeProposal: false, deferred: false, ...extra,
});

function gateWithTools(): FakeGate {
  const gate = new FakeGate();
  gate.register(desc("memory.search"), async (input, ctx) => ({ found: input.q, agent: ctx.agent.id, run: ctx.runId }));
  gate.register(desc("mcp:github:create_issue", { action: "write", capabilities: ["reads-untrusted", "external-change"], requiresChangeProposal: true }), async () => "created");
  gate.register(desc("secret.tool"), async () => "never");
  return gate;
}

async function connect(url: string, token?: string): Promise<Client> {
  const client = new Client({ name: "test-cli", version: "1" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(url), token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}));
  return client;
}

describe("serveTeamBotTools", () => {
  it("serves the agent's tools over loopback HTTP and routes calls through gate.call with the run context", async () => {
    const hub = createMcpHub({ db: Db.memory() });
    hubs.push(hub);
    const gate = gateWithTools();
    const { httpUrl, stdioCommand } = await hub.serveTeamBotTools(gate);
    expect(httpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(stdioCommand[0]).toBe(process.execPath);

    const agent = makeAgent(["memory.search", "mcp:github"], "agt_seo");
    const access = await hub.issueRunAccess({ agent, runId: "run_42", taskId: "tsk_7" });
    expect(access.http.transport).toMatchObject({ kind: "http", url: httpUrl });

    const client = await connect(httpUrl, access.token);
    expect(client.getInstructions()).toContain("tool gate");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["mcp__github__create_issue", "memory_search"]);
    const create = tools.find((t) => t.name === "mcp__github__create_issue")!;
    expect(Object.keys(create.inputSchema.properties ?? {})).toContain("teambotChangeProposalId");

    const res = await client.callTool({ name: "memory_search", arguments: { q: "pricing" } });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse((res.content as { text: string }[])[0]!.text)).toEqual({ found: "pricing", agent: "agt_seo", run: "run_42" });

    await client.callTool({ name: "mcp__github__create_issue", arguments: { q: "x", teambotChangeProposalId: "chg_1" } });
    const last = gate.calls.at(-1)!;
    expect(last.call).toMatchObject({ runId: "run_42", agentId: "agt_seo", taskId: "tsk_7", toolId: "mcp:github:create_issue", input: { q: "x" }, changeProposalId: "chg_1" });
    expect(last.ctx).toMatchObject({ runId: "run_42", taskId: "tsk_7" });
  });

  it("refuses requests without a valid token, after revoke, and from a foreign Host", async () => {
    const hub = createMcpHub({ db: Db.memory() });
    hubs.push(hub);
    const { httpUrl } = await hub.serveTeamBotTools(gateWithTools());
    const post = (headers: Record<string, string>) =>
      fetch(httpUrl, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });

    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: "Bearer wrong" })).status).toBe(401);

    const controller = new AbortController();
    const access = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_1", signal: controller.signal });
    expect((await post({ authorization: `Bearer ${access.token}`, "mcp-protocol-version": "2025-06-18" })).status).toBe(200);
    controller.abort();
    expect((await post({ authorization: `Bearer ${access.token}` })).status).toBe(401);

    const again = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_2" });
    expect(hub.revokeRun("run_2")).toBe(1);
    expect((await post({ authorization: `Bearer ${again.token}` })).status).toBe(401);

    const third = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_3", ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 5));
    expect((await post({ authorization: `Bearer ${third.token}` })).status).toBe(401);

    const fourth = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_4" });
    expect((await post({ authorization: `Bearer ${fourth.token}`, origin: "https://evil.example" })).status).toBe(403);
  });

  it("offers deferred tools only through tool search and tool call", async () => {
    const hub = createMcpHub({ db: Db.memory() });
    hubs.push(hub);
    const gate = gateWithTools();
    gate.register(desc("mcp:analytics:report", { deferred: true, description: "Traffic report per page" }), async (input) => ({ report: input.q }));
    const { httpUrl } = await hub.serveTeamBotTools(gate);
    const access = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_1" });
    const client = await connect(httpUrl, access.token);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("teambot_tool_search");
    expect(names).not.toContain("mcp__analytics__report");

    const found = await client.callTool({ name: "teambot_tool_search", arguments: { query: "traffic report" } });
    const hits = JSON.parse((found.content as { text: string }[])[0]!.text) as { name: string }[];
    expect(hits[0]!.name).toBe("mcp__analytics__report");
    const called = await client.callTool({ name: "teambot_tool_call", arguments: { name: "mcp__analytics__report", arguments: { q: "/kopen" } } });
    expect(JSON.parse((called.content as { text: string }[])[0]!.text)).toEqual({ report: "/kopen" });
    expect(gate.calls.at(-1)!.call.toolId).toBe("mcp:analytics:report");

    const unknown = await client.callTool({ name: "teambot_tool_call", arguments: { name: "secret_tool_nope" } });
    expect(unknown.isError).toBe(true);
  });

  it("reports gate refusals as tool errors and hides tools outside the agent's access", async () => {
    const hub = createMcpHub({ db: Db.memory() });
    hubs.push(hub);
    const gate = gateWithTools();
    const { httpUrl } = await hub.serveTeamBotTools(gate);
    const access = await hub.issueRunAccess({ agent: makeAgent(["memory.search"]), runId: "run_1" });
    const client = await connect(httpUrl, access.token);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["memory_search"]);
    const res = await client.callTool({ name: "secret_tool", arguments: {} });
    expect(res.isError).toBe(true);
    expect(gate.calls.some((c) => c.call.toolId === "secret.tool")).toBe(false);
  });

  it("works through the stdio entry with the token in its environment", async () => {
    const hub = createMcpHub({ db: Db.memory() });
    hubs.push(hub);
    const gate = gateWithTools();
    await hub.serveTeamBotTools(gate);
    const access = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_stdio" });
    const t = access.stdio.transport;
    if (t.kind !== "stdio") throw new Error("expected stdio");
    const client = new Client({ name: "stdio-cli", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: t.command, args: t.args ?? [], env: t.env ?? {} }));
    const names = (await client.listTools()).tools.map((x) => x.name);
    expect(names).toContain("memory_search");
    const res = await client.callTool({ name: "memory_search", arguments: { q: "via stdio" } });
    expect(JSON.parse((res.content as { text: string }[])[0]!.text)).toMatchObject({ found: "via stdio", run: "run_stdio" });
  });

  it("drops expired tokens when new ones are issued", async () => {
    const hub = createMcpHub({ db: Db.memory() });
    hubs.push(hub);
    await hub.serveTeamBotTools(gateWithTools());
    await hub.issueRunAccess({ agent: makeAgent(), runId: "run_old", ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 5));
    await hub.issueRunAccess({ agent: makeAgent(), runId: "run_new" });
    expect(hub.revokeRun("run_old")).toBe(0);
    expect(hub.revokeRun("run_new")).toBe(1);
  });

  it("makes MCP-safe, stable tool names", () => {
    expect(mcpToolName("mcp:github:create_issue")).toBe("mcp__github__create_issue");
    expect(mcpToolName("files.read")).toBe("files_read");
    const long = mcpToolName(`mcp:${"x".repeat(40)}:${"y".repeat(40)}`);
    expect(long.length).toBeLessThanOrEqual(56);
    expect(long).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(mcpToolName(`mcp:${"x".repeat(40)}:${"y".repeat(40)}`)).toBe(long);
  });
});
