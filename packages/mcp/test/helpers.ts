import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  AgentDefinition,
  nowIso,
  type AgentRegistry,
  type Approval,
  type ApprovalService,
  type Login,
  type NotificationInput,
  type Notifier,
  type ToolCall,
  type ToolCallContext,
  type ToolCallDescriber,
  type ToolDescriptor,
  type ToolGate,
  type ToolHandler,
  type ToolRegistration,
  type ToolResult,
  type Vault,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { createMcpHub, type McpHubDeps, type TeamBotMcpHub } from "../src/index.ts";

export interface FakeTool {
  name: string;
  title?: string;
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
      ...(t.title ? { title: t.title } : {}),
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

/** Gate double: access by prefix, optional approval requirement per tool (pending-approval, then approvalId). */
export class FakeGate implements ToolGate {
  tools = new Map<string, { descriptor: ToolDescriptor; handler: ToolHandler; describeCall?: ToolCallDescriber }>();
  calls: { call: ToolCall; ctx: ToolCallContext }[] = [];
  searches: string[] = [];
  needsApproval = new Set<string>();
  register(descriptor: ToolDescriptor, handler: ToolHandler, opts?: ToolRegistration): void {
    if (this.tools.has(descriptor.id)) throw new Error(`duplicate tool ${descriptor.id}`);
    this.tools.set(descriptor.id, { descriptor, handler, ...(opts?.describeCall ? { describeCall: opts.describeCall } : {}) });
  }
  unregister(toolId: string): void {
    this.tools.delete(toolId);
  }
  toolsFor(agent: AgentDefinition): ToolDescriptor[] {
    const allowed = agent.access.tools;
    return [...this.tools.values()].map((t) => t.descriptor).filter((d) => allowed.includes("*") || allowed.some((a) => d.id === a || d.id.startsWith(`${a}:`)));
  }
  search(agent: AgentDefinition, query: string, limit = 10): ToolDescriptor[] {
    this.searches.push(query);
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    return this.toolsFor(agent).filter((d) => d.deferred && terms.some((w) => `${d.id} ${d.description}`.toLowerCase().includes(w))).slice(0, limit);
  }
  async call(call: ToolCall, ctx: ToolCallContext): Promise<ToolResult> {
    this.calls.push({ call, ctx });
    const base = { callId: call.id, durationMs: 0, costUsd: 0 };
    const tool = this.tools.get(call.toolId);
    if (!tool || !this.toolsFor(ctx.agent).some((d) => d.id === call.toolId)) return { ...base, ok: false, error: "not allowed", gate: "denied" };
    if (this.needsApproval.has(call.toolId) && !call.approvalId) return { ...base, ok: false, error: "waiting for approval", gate: "pending-approval", approvalId: "apr_fake" };
    try {
      const output = await tool.handler(call.input, { ...ctx, ...(call.approvalId ? { approvalId: call.approvalId } : {}), reportCost: () => {}, lookupCall: () => undefined });
      return { ...base, ok: true, output, gate: "allowed" };
    } catch (err) {
      return { ...base, ok: false, error: err instanceof Error ? err.message : String(err), gate: "allowed" };
    }
  }
  stopAll(): { aborted: number } {
    return { aborted: 0 };
  }
  resumeAll(): void {}
  halted(): boolean {
    return false;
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

export class FakeRegistry implements Pick<AgentRegistry, "get"> {
  agents = new Map<string, AgentDefinition>();
  constructor(...agents: AgentDefinition[]) {
    for (const a of agents) this.agents.set(a.id, a);
  }
  get(id: string): AgentDefinition | undefined {
    return this.agents.get(id);
  }
  set(a: AgentDefinition): void {
    this.agents.set(a.id, a);
  }
}

/** Approvals double: waitFor resolves once the test decides (or immediately with `auto`). */
export class FakeApprovals implements Pick<ApprovalService, "waitFor"> {
  auto: Approval["status"] | undefined;
  waits: string[] = [];
  private pending = new Map<string, (status: Approval["status"]) => void>();
  async waitFor(id: string, signal?: AbortSignal): Promise<Approval> {
    this.waits.push(id);
    const status = this.auto ?? (await new Promise<Approval["status"]>((resolve, reject) => {
      this.pending.set(id, resolve);
      signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    return { id, agentId: "agt_test", kind: "tool-call", title: "t", explanation: "e", payload: {}, status, createdAt: nowIso() };
  }
  decide(id: string, status: Approval["status"]): void {
    this.pending.get(id)?.(status);
    this.pending.delete(id);
  }
}

export class FakeNotifier implements Pick<Notifier, "notify"> {
  sent: NotificationInput[] = [];
  notify(n: NotificationInput): void {
    this.sent.push(n);
  }
}

export function makeAgent(tools: string[] = ["*"], id = "agt_test"): AgentDefinition {
  return AgentDefinition.parse({ id, slug: "tester", name: "Tester", role: "test", model: { primary: "local:test" }, access: { tools }, createdAt: nowIso(), updatedAt: nowIso() });
}

/** A hub with a fresh vault and, by default, a registry with the default test agent and auto-approving approvals. */
export function makeHub(db: Db, extra: Partial<McpHubDeps> = {}): TeamBotMcpHub & { vault: FakeVault } {
  const vault = (extra.vault as FakeVault | undefined) ?? new FakeVault();
  const hub = createMcpHub({ db, vault, agents: new FakeRegistry(makeAgent()), approvals: new FakeApprovals(), ...extra });
  return Object.assign(hub, { vault });
}

export async function waitFor(check: () => boolean, timeoutMs = 5_000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
