import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { AgentDefinition, nowIso, type Login, type ToolCall, type ToolContext, type ToolDescriptor, type ToolGate, type ToolHandler, type ToolResult, type Vault } from "@teambot/contracts";

export interface FakeTool {
  name: string;
  description?: string;
  readOnly?: boolean;
  handler?: (args: Record<string, unknown>) => CallToolResult | Promise<CallToolResult>;
}

/** A real MCP server (SDK Server class) with the given tools. */
export function makeServer(tools: FakeTool[] | (() => FakeTool[])): Server {
  const list = () => (typeof tools === "function" ? tools() : tools);
  const server = new Server({ name: "fake", version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: list().map((t): Tool => ({
      name: t.name,
      description: t.description ?? `${t.name} tool`,
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
      ...(t.readOnly !== undefined ? { annotations: { readOnlyHint: t.readOnly } } : {}),
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = list().find((t) => t.name === req.params.name);
    if (!tool) return { content: [{ type: "text", text: "no such tool" }], isError: true };
    if (tool.handler) return tool.handler(req.params.arguments ?? {});
    return { content: [{ type: "text", text: `${tool.name}:${JSON.stringify(req.params.arguments ?? {})}` }] };
  });
  return server;
}

/** Transport factory input for createMcpHub: a fresh in-memory server per connection attempt. */
export function inMemory(makeFor: (id: string) => Server | "fail" | "hang" | undefined): (s: { id: string }) => Transport | undefined {
  return (s) => {
    const what = makeFor(s.id);
    if (what === undefined) return undefined;
    if (what === "fail") {
      return { start: async () => { throw new Error("spawn failed"); }, send: async () => {}, close: async () => {} } as Transport;
    }
    const [client, server] = InMemoryTransport.createLinkedPair();
    if (what !== "hang") void what.connect(server);
    return client;
  };
}

export class FakeGate implements ToolGate {
  tools = new Map<string, { descriptor: ToolDescriptor; handler: ToolHandler }>();
  calls: { call: ToolCall; ctx: Omit<ToolContext, "credentials"> }[] = [];
  register(descriptor: ToolDescriptor, handler: ToolHandler): void {
    if (this.tools.has(descriptor.id)) throw new Error(`duplicate tool ${descriptor.id}`);
    this.tools.set(descriptor.id, { descriptor, handler });
  }
  unregister(toolId: string): void {
    this.tools.delete(toolId);
  }
  toolsFor(agent: AgentDefinition): ToolDescriptor[] {
    const allowed = agent.access.tools;
    return [...this.tools.values()].map((t) => t.descriptor).filter((d) => allowed.includes("*") || allowed.some((a) => d.id === a || d.id.startsWith(`${a}:`)));
  }
  async call(call: ToolCall, ctx: Omit<ToolContext, "credentials">): Promise<ToolResult> {
    this.calls.push({ call, ctx });
    const base = { callId: call.id, durationMs: 0, costUsd: 0 };
    const tool = this.tools.get(call.toolId);
    if (!tool || !this.toolsFor(ctx.agent).some((d) => d.id === call.toolId)) return { ...base, ok: false, error: "not allowed", gate: "denied" };
    try {
      return { ...base, ok: true, output: await tool.handler(call.input, ctx), gate: "allowed" };
    } catch (err) {
      return { ...base, ok: false, error: err instanceof Error ? err.message : String(err), gate: "allowed" };
    }
  }
  /** Calls a registered tool the way the engine would. */
  invoke(toolId: string, input: Record<string, unknown> = {}, agent = makeAgent()): Promise<ToolResult> {
    return this.call({ id: `tcl_${Math.random().toString(36).slice(2)}`, runId: "run_test", agentId: agent.id, toolId, input, at: nowIso() }, { agent, runId: "run_test" });
  }
}

export class FakeVault implements Vault {
  loginsById = new Map<string, Login>();
  secrets = new Map<string, Record<string, string>>();
  logins(): Login[] {
    return [...this.loginsById.values()];
  }
  upsertLogin(l: Login): Login {
    this.loginsById.set(l.id, l);
    return l;
  }
  async setSecret(loginId: string, secret: Record<string, string>): Promise<void> {
    this.secrets.set(loginId, { ...secret });
  }
  async getSecret(loginId: string): Promise<Record<string, string> | undefined> {
    const s = this.secrets.get(loginId);
    return s ? { ...s } : undefined;
  }
  async removeLogin(id: string): Promise<void> {
    this.loginsById.delete(id);
    this.secrets.delete(id);
  }
}

export function makeAgent(tools: string[] = ["*"], id = "agt_test"): AgentDefinition {
  return AgentDefinition.parse({ id, slug: "tester", name: "Tester", role: "test", model: { primary: "local:test" }, access: { tools }, createdAt: nowIso(), updatedAt: nowIso() });
}

export async function waitFor(check: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
