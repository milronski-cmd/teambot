import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CHANGE_PROPOSAL_FIELD, errorStatus, MCP_TOOL_NAME_MAX, McpServerConfig, TEAMBOT_MCP, type ToolDescriptor } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { createMcpHub, mcpToolName, type TeamBotMcpHub } from "../src/index.ts";
import { nameTools, TeamBotToolServer } from "../src/serve.ts";
import { FakeApprovals, FakeGate, FakeRegistry, FakeVault, makeAgent } from "./helpers.ts";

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
  gate.register(desc("memory_search"), async (input, ctx) => ({ found: input.q, agent: ctx.agent.id, run: ctx.runId, task: ctx.taskId ?? null }));
  gate.register(desc("mcp:github:create_issue", { action: "write", capabilities: ["reads-untrusted", "external-change"], requiresChangeProposal: true }), async (input) => ({ created: input }));
  gate.register(desc("secret.tool"), async () => "never");
  return gate;
}

function serveHub(agents = new FakeRegistry(makeAgent()), approvals = new FakeApprovals()) {
  const hub = createMcpHub({ db: Db.memory(), vault: new FakeVault(), agents, approvals });
  hubs.push(hub);
  return { hub, agents, approvals };
}

async function connect(url: string, token?: string): Promise<Client> {
  const client = new Client({ name: "test-cli", version: "1" });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(url), token ? { requestInit: { headers: { Authorization: `Bearer ${token}` } } } : {}));
  return client;
}

const text = (res: unknown): string => (res as { content: { text: string }[] }).content[0]!.text;
const callIdOf = (res: unknown): string => String((res as { _meta?: Record<string, unknown> })._meta?.["teambot/callId"]);

describe("serveTeamBotTools", () => {
  it("serves the agent's tools over loopback HTTP and routes calls through the gate with the run context", async () => {
    const agent = makeAgent(["memory_search", "mcp:github"], "agt_seo");
    const { hub } = serveHub(new FakeRegistry(agent));
    const gate = gateWithTools();
    const { httpUrl, stdioCommand } = await hub.serveTeamBotTools(gate);
    expect(httpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(stdioCommand[0]).toBe(process.execPath);

    const access = await hub.issueRunAccess({ agent, runId: "run_42", taskId: "tsk_7" });
    expect(McpServerConfig.parse(access.http)).toMatchObject({ id: TEAMBOT_MCP.serverId, transport: { kind: "http", url: httpUrl, headers: { [TEAMBOT_MCP.header]: `Bearer ${access.token}` } } });
    expect(McpServerConfig.parse(access.stdio).transport).toMatchObject({ kind: "stdio", env: { [TEAMBOT_MCP.env.url]: httpUrl, [TEAMBOT_MCP.env.token]: access.token } });

    const client = await connect(httpUrl, access.token);
    expect(client.getInstructions()).toContain("tool gate");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["mcp__github__create_issue", "memory_search"]);
    const create = tools.find((t) => t.name === "mcp__github__create_issue")!;
    expect(create.inputSchema.required).toContain(CHANGE_PROPOSAL_FIELD);

    const res = await client.callTool({ name: "memory_search", arguments: { q: "pricing", runId: "run_forged", agentId: "agt_chief" } });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(text(res))).toEqual({ found: "pricing", agent: "agt_seo", run: "run_42", task: "tsk_7" });

    await client.callTool({ name: "mcp__github__create_issue", arguments: { q: "x", [CHANGE_PROPOSAL_FIELD]: "chg_1" } });
    const last = gate.calls.at(-1)!;
    expect(last.call).toMatchObject({ runId: "run_42", agentId: "agt_seo", taskId: "tsk_7", toolId: "mcp:github:create_issue", input: { q: "x" }, changeProposalId: "chg_1" });
    expect(last.ctx).toMatchObject({ runId: "run_42", taskId: "tsk_7" });
    expect(gate.calls.find((c) => c.call.toolId === "memory_search")!.call).toMatchObject({ runId: "run_42", agentId: "agt_seo" });
  });

  it("lists only chat-scope tools for a run without a task and marks its calls as chat, so the gate refuses task work", async () => {
    const agent = makeAgent(["memory_search", "mcp:github"], "agt_seo");
    const { hub } = serveHub(new FakeRegistry(agent));
    const gate = gateWithTools();
    const { httpUrl } = await hub.serveTeamBotTools(gate);
    const chat = await connect(httpUrl, (await hub.issueRunAccess({ agent, runId: "run_chat" })).token);
    expect((await chat.listTools()).tools.map((t) => t.name)).toEqual(["memory_search"]);
    await chat.callTool({ name: "memory_search", arguments: { q: "x" } });
    expect(gate.calls.at(-1)!.ctx).toMatchObject({ runId: "run_chat", chat: true });
    await chat.callTool({ name: "mcp__github__create_issue", arguments: { q: "x", [CHANGE_PROPOSAL_FIELD]: "chg_1" } });
    expect(gate.calls.at(-1)!.call.toolId).toBe("mcp:github:create_issue");
    expect(gate.calls.at(-1)!.ctx).toMatchObject({ chat: true });

    const task = await connect(httpUrl, (await hub.issueRunAccess({ agent, runId: "run_task", taskId: "tsk_1" })).token);
    expect((await task.listTools()).tools.map((t) => t.name).sort()).toEqual(["mcp__github__create_issue", "memory_search"]);
  });

  it("ends each result with the gate's call id so CLI agents can cite tool evidence", async () => {
    const { hub } = serveHub();
    const gate = gateWithTools();
    const { httpUrl } = await hub.serveTeamBotTools(gate);
    const access = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_1" });
    const client = await connect(httpUrl, access.token);
    const res = await client.callTool({ name: "memory_search", arguments: { q: "x" } });
    const id = gate.calls.at(-1)!.call.id;
    expect(callIdOf(res)).toBe(id);
    expect((res.content as { text: string }[]).at(-1)!.text).toBe(`TeamBot call id: ${id}`);
  });

  it("keeps the change proposal field for tools that do not require one", async () => {
    const { hub } = serveHub();
    const gate = gateWithTools();
    const { httpUrl } = await hub.serveTeamBotTools(gate);
    const access = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_1" });
    const client = await connect(httpUrl, access.token);
    await client.callTool({ name: "memory_search", arguments: { q: "x", [CHANGE_PROPOSAL_FIELD]: "chg_9" } });
    expect(gate.calls.at(-1)!.call).toMatchObject({ input: { q: "x", [CHANGE_PROPOSAL_FIELD]: "chg_9" } });
    expect(gate.calls.at(-1)!.call.changeProposalId).toBeUndefined();
  });

  it("waits for the person's approval and re-submits the call with the approval id", async () => {
    const approvals = new FakeApprovals();
    const { hub } = serveHub(undefined, approvals);
    const gate = gateWithTools();
    gate.needsApproval.add("memory_search");
    const { httpUrl } = await hub.serveTeamBotTools(gate);
    const access = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_1" });
    const client = await connect(httpUrl, access.token);

    const pending = client.callTool({ name: "memory_search", arguments: { q: "approved" } });
    await new Promise((r) => setTimeout(r, 50));
    expect(approvals.waits).toEqual(["apr_fake"]);
    approvals.decide("apr_fake", "approved");
    const res = await pending;
    expect(JSON.parse(text(res))).toMatchObject({ found: "approved" });
    expect(gate.calls.map((c) => c.call.approvalId)).toEqual([undefined, "apr_fake"]);

    const denied = client.callTool({ name: "memory_search", arguments: { q: "no" } });
    await new Promise((r) => setTimeout(r, 50));
    approvals.decide("apr_fake", "denied");
    const out = await denied;
    expect(out.isError).toBe(true);
    expect(text(out)).toMatch(/^\[denied\] not approved \(denied\)/);
    expect(gate.calls).toHaveLength(3);
  });

  it("stops waiting for an approval when the run is stopped", async () => {
    const approvals = new FakeApprovals();
    const { hub } = serveHub(undefined, approvals);
    const gate = gateWithTools();
    gate.needsApproval.add("memory_search");
    const { httpUrl } = await hub.serveTeamBotTools(gate);
    const run = new AbortController();
    const access = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_1", signal: run.signal });
    const client = await connect(httpUrl, access.token);
    const pending = client.callTool({ name: "memory_search", arguments: { q: "x" } });
    await new Promise((r) => setTimeout(r, 50));
    run.abort();
    const res = await pending;
    expect(res.isError).toBe(true);
    expect(gate.calls).toHaveLength(1);
  });

  it("reads the agent from the registry on every request, so access changes during a run apply", async () => {
    const agents = new FakeRegistry(makeAgent(["memory_search"]));
    const { hub } = serveHub(agents);
    const gate = gateWithTools();
    const { httpUrl } = await hub.serveTeamBotTools(gate);
    const access = await hub.issueRunAccess({ agent: makeAgent(["*"]), runId: "run_1", taskId: "tsk_1" });
    const client = await connect(httpUrl, access.token);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["memory_search"]);

    agents.set(makeAgent(["memory_search", "mcp:github"]));
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual(["mcp__github__create_issue", "memory_search"]);

    agents.set(makeAgent([]));
    const refused = await client.callTool({ name: "memory_search", arguments: {} });
    expect(refused.isError).toBe(true);
    expect(gate.calls).toHaveLength(0);

    agents.agents.clear();
    const res = await fetch(httpUrl, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${access.token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(res.status).toBe(403);
  });

  it("refuses run access for an agent the registry does not know, and before serving", async () => {
    const { hub } = serveHub(new FakeRegistry());
    expect(errorStatus(await hub.issueRunAccess({ agent: makeAgent(), runId: "run_1" }).catch((e: unknown) => e))).toBe(409);
    await hub.serveTeamBotTools(gateWithTools());
    expect(errorStatus(await hub.issueRunAccess({ agent: makeAgent(), runId: "run_1" }).catch((e: unknown) => e))).toBe(404);
  });

  it("refuses requests without a valid token, after revoke, after the TTL and from a foreign origin", async () => {
    const { hub } = serveHub();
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
    again.revoke();
    expect((await post({ authorization: `Bearer ${again.token}` })).status).toBe(401);

    const third = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_3", ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 5));
    expect((await post({ authorization: `Bearer ${third.token}` })).status).toBe(401);

    const fourth = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_4" });
    expect((await post({ authorization: `Bearer ${fourth.token}`, origin: "https://evil.example" })).status).toBe(403);
  });

  it("offers deferred tools only through tool search (gate.search) and tool call", async () => {
    const { hub } = serveHub();
    const gate = gateWithTools();
    gate.register(desc("mcp:analytics:report", { deferred: true, description: "Traffic report per page" }), async (input) => ({ report: input.q }));
    const { httpUrl } = await hub.serveTeamBotTools(gate);
    const access = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_1" });
    const client = await connect(httpUrl, access.token);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain(TEAMBOT_MCP.searchTool);
    expect(names).toContain(TEAMBOT_MCP.callTool);
    expect(names).not.toContain("mcp__analytics__report");

    const found = await client.callTool({ name: TEAMBOT_MCP.searchTool, arguments: { query: "traffic report" } });
    expect(gate.searches).toEqual(["traffic report"]);
    const hits = JSON.parse(text(found)) as { name: string }[];
    expect(hits.map((h) => h.name)).toEqual(["mcp__analytics__report"]);
    const called = await client.callTool({ name: TEAMBOT_MCP.callTool, arguments: { name: "mcp__analytics__report", arguments: { q: "/kopen" } } });
    expect(JSON.parse(text(called))).toEqual({ report: "/kopen" });
    expect(gate.calls.at(-1)!.call.toolId).toBe("mcp:analytics:report");

    const unknown = await client.callTool({ name: TEAMBOT_MCP.callTool, arguments: { name: "secret_tool_nope" } });
    expect(unknown.isError).toBe(true);
  });

  it("reports gate refusals as tool errors and hides tools outside the agent's access", async () => {
    const agents = new FakeRegistry(makeAgent(["memory_search"]));
    const { hub } = serveHub(agents);
    const gate = gateWithTools();
    const { httpUrl } = await hub.serveTeamBotTools(gate);
    const access = await hub.issueRunAccess({ agent: makeAgent(["memory_search"]), runId: "run_1" });
    const client = await connect(httpUrl, access.token);
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(["memory_search"]);
    const res = await client.callTool({ name: "secret_tool", arguments: {} });
    expect(res.isError).toBe(true);
    expect(gate.calls.some((c) => c.call.toolId === "secret.tool")).toBe(false);
  });

  it("works through the stdio entry with the token in its environment and loopback in NO_PROXY", async () => {
    const { hub } = serveHub();
    const gate = gateWithTools();
    await hub.serveTeamBotTools(gate);
    const access = await hub.issueRunAccess({ agent: makeAgent(), runId: "run_stdio" });
    const t = access.stdio.transport;
    if (t.kind !== "stdio") throw new Error("expected stdio");
    expect((t.env!.NO_PROXY ?? "").split(",")).toEqual(expect.arrayContaining(["127.0.0.1", "localhost", "::1"]));
    expect((process.env.NO_PROXY ?? "").split(",")).toEqual(expect.arrayContaining(["127.0.0.1", "localhost", "::1"]));
    const client = new Client({ name: "stdio-cli", version: "1" });
    clients.push(client);
    await client.connect(new StdioClientTransport({ command: t.command, args: t.args ?? [], env: { ...t.env, HTTP_PROXY: "http://127.0.0.1:9", HTTPS_PROXY: "http://127.0.0.1:9", NODE_USE_ENV_PROXY: "1" } }));
    const names = (await client.listTools()).tools.map((x) => x.name);
    expect(names).toContain("memory_search");
    const res = await client.callTool({ name: "memory_search", arguments: { q: "via stdio" } });
    expect(JSON.parse(text(res))).toMatchObject({ found: "via stdio", run: "run_stdio" });
  });

  it("drops expired tokens when new ones are issued", async () => {
    const server = new TeamBotToolServer({ agents: new FakeRegistry(makeAgent()), approvals: new FakeApprovals(), now: () => new Date(), texts: () => ({ instructions: "", searchDescription: "", callDescription: "", changeProposalField: "", callId: "{id}" }) });
    server.issue({ agent: makeAgent(), runId: "run_old", ttlMs: 1 });
    await new Promise((r) => setTimeout(r, 5));
    server.issue({ agent: makeAgent(), runId: "run_new" });
    expect(server.grantCount()).toBe(1);
  });

  it("makes MCP-safe, stable tool names of at most MCP_TOOL_NAME_MAX characters", () => {
    expect(mcpToolName("mcp:github:create_issue")).toBe("mcp__github__create_issue");
    expect(mcpToolName("files.read")).toBe("files_read");
    const id = `mcp:${"x".repeat(40)}:${"y".repeat(40)}`;
    const long = mcpToolName(id);
    expect(long).toHaveLength(MCP_TOOL_NAME_MAX);
    expect(long).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(mcpToolName(id)).toBe(long);
    const named = [...nameTools([desc("a.b"), desc("a_b"), desc(TEAMBOT_MCP.searchTool)]).keys()];
    expect(named).toEqual(["a_b", "a_b_2", `${TEAMBOT_MCP.searchTool}_2`]);
    expect(named.every((n) => n.length <= MCP_TOOL_NAME_MAX)).toBe(true);
  });
});
