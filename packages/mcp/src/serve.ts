import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  allowedInChat,
  callWithApproval,
  CHANGE_PROPOSAL_FIELD,
  MCP_TOOL_NAME_MAX,
  newId,
  nowIso,
  ServiceError,
  TEAMBOT_MCP,
  type AgentDefinition,
  type AgentRegistry,
  type ApprovalService,
  type Clock,
  type ToolDescriptor,
  type ToolGate,
  type ToolResult,
} from "@teambot/contracts";
import { BodyTooLarge, readBody, send } from "./loopback.ts";
import type { RunScope } from "./types.ts";

const MAX_BODY = 4 * 1024 * 1024;
const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000;
const SEARCH_LIMIT = 10;
const CALL_ID_META = "teambot/callId";

interface Grant {
  agentId: string;
  runId: string;
  taskId?: string;
  signal?: AbortSignal;
  expiresAt: number;
  revoke: () => void;
}

export interface ServeTexts {
  instructions: string;
  searchDescription: string;
  callDescription: string;
  changeProposalField: string;
  /** Line appended to every successful result; "{id}" is the gate's ToolCall id (for tool evidence). */
  callId: string;
}

export interface ServeDeps {
  /** The run's agent is read here on every request, so access changes during a run apply at once. */
  agents: Pick<AgentRegistry, "get">;
  approvals: Pick<ApprovalService, "waitFor">;
  now: Clock;
  texts: () => ServeTexts;
}

const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

/**
 * MCP-safe tool name for a gate tool id (TEAMBOT_MCP): ":" -> "__", other characters outside [A-Za-z0-9_-] -> "_",
 * at most MCP_TOOL_NAME_MAX characters; longer names keep a prefix and end in a hash of the id.
 */
export function mcpToolName(toolId: string): string {
  const clean = toolId.replace(/:/g, "__").replace(/[^A-Za-z0-9_-]/g, "_");
  if (clean.length <= MCP_TOOL_NAME_MAX) return clean;
  const hash = createHash("sha256").update(toolId).digest("hex").slice(0, 8);
  return `${clean.slice(0, MCP_TOOL_NAME_MAX - 9)}_${hash}`;
}

/** Name -> gate tool for one agent's tool list; deterministic, so names are stable within and across sessions. */
export function nameTools(tools: ToolDescriptor[]): Map<string, ToolDescriptor> {
  const byName = new Map<string, ToolDescriptor>();
  const reserved = new Set<string>([TEAMBOT_MCP.searchTool, TEAMBOT_MCP.callTool]);
  for (const t of [...tools].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const base = mcpToolName(t.id);
    let name = base;
    for (let n = 2; byName.has(name) || reserved.has(name); n++) name = `${base.slice(0, MCP_TOOL_NAME_MAX - 1 - String(n).length)}_${n}`;
    byName.set(name, t);
  }
  return byName;
}

/**
 * TeamBot's own tools as an MCP server for agent CLIs. Each request carries a per-run bearer token; the token maps to
 * { agent, runId, taskId } inside the hub and nothing the client sends can change that. Every call goes through
 * callWithApproval with that context and the run's signal, so access lists, policies, budgets, change proposals and
 * approvals apply exactly as for TeamBot's own runtime.
 */
export class TeamBotToolServer {
  private gate: ToolGate | undefined;
  private grants = new Map<string, Grant>();
  private deps: ServeDeps;

  constructor(deps: ServeDeps) {
    this.deps = deps;
  }

  setGate(gate: ToolGate): void {
    this.gate = gate;
  }

  issue(scope: RunScope): { token: string; revoke: () => void } {
    if (!this.deps.agents.get(scope.agent.id)) throw new ServiceError("unknown-agent", 404, `agent "${scope.agent.id}" is not in the registry`);
    const now = this.deps.now().getTime();
    for (const g of [...this.grants.values()]) if (g.expiresAt <= now) g.revoke();
    const token = randomBytes(32).toString("base64url");
    const key = hashToken(token);
    const onAbort = () => revoke();
    const revoke = () => {
      this.grants.delete(key);
      scope.signal?.removeEventListener("abort", onAbort);
    };
    const grant: Grant = { agentId: scope.agent.id, runId: scope.runId, expiresAt: now + (scope.ttlMs ?? DEFAULT_TTL_MS), revoke };
    if (scope.taskId) grant.taskId = scope.taskId;
    if (scope.signal) grant.signal = scope.signal;
    this.grants.set(key, grant);
    if (scope.signal?.aborted) revoke();
    else scope.signal?.addEventListener("abort", onAbort, { once: true });
    return { token, revoke };
  }

  /** Tokens held in memory (expired ones are dropped when the next token is issued). */
  grantCount(): number {
    return this.grants.size;
  }

  revokeAll(): void {
    for (const g of [...this.grants.values()]) g.revoke();
  }

  private grantFor(req: IncomingMessage): Grant | undefined {
    const header = req.headers[TEAMBOT_MCP.header];
    const m = /^Bearer\s+(\S+)$/i.exec(typeof header === "string" ? header : "");
    if (!m?.[1]) return undefined;
    const grant = this.grants.get(hashToken(m[1]));
    if (!grant) return undefined;
    if (grant.expiresAt <= this.deps.now().getTime()) {
      grant.revoke();
      return undefined;
    }
    return grant;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const grant = this.grantFor(req);
    if (!grant || !this.gate) {
      return send(res, 401, rpcError(-32001, "Unauthorized"), "application/json", { "www-authenticate": "Bearer" });
    }
    const agent = this.deps.agents.get(grant.agentId);
    if (!agent) return send(res, 403, rpcError(-32001, "The agent of this run no longer exists"), "application/json");
    if (req.method !== "POST") {
      return send(res, 405, rpcError(-32000, "Method not allowed"), "application/json", { allow: "POST" });
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req, MAX_BODY));
    } catch (err) {
      const tooLarge = err instanceof BodyTooLarge;
      return send(res, tooLarge ? 413 : 400, rpcError(-32700, tooLarge ? "Request too large" : "Parse error"), "application/json");
    }
    const server = this.serverFor(this.gate, grant);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  private serverFor(gate: ToolGate, grant: Grant): Server {
    const texts = this.deps.texts();
    const server = new Server({ name: TEAMBOT_MCP.serverId, version: "5.0.0" }, { capabilities: { tools: {} }, instructions: texts.instructions });
    const currentAgent = (): AgentDefinition | undefined => this.deps.agents.get(grant.agentId);
    // A run without a task is a chat turn: only chat-scope tools are listed (contracts allowedInChat). A call of another
    // tool still goes to the gate, which refuses it on record with a hint to create a task.
    const chat = !grant.taskId;
    const listed = (named: Map<string, ToolDescriptor>): [string, ToolDescriptor][] => [...named].filter(([, t]) => !chat || allowedInChat(t));

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const agent = currentAgent();
      if (!agent) return { tools: [] };
      const tools: Tool[] = [];
      let deferred = 0;
      for (const [name, t] of listed(nameTools(gate.toolsFor(agent)))) {
        if (t.deferred) deferred++;
        else tools.push(toMcpTool(name, t, texts));
      }
      if (deferred > 0) {
        tools.push(
          { name: TEAMBOT_MCP.searchTool, description: texts.searchDescription, inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 25 } }, required: ["query"] }, annotations: { readOnlyHint: true } },
          { name: TEAMBOT_MCP.callTool, description: texts.callDescription, inputSchema: { type: "object", properties: { name: { type: "string" }, arguments: { type: "object" } }, required: ["name"] } },
        );
      }
      return { tools };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
      const agent = currentAgent();
      if (!agent) return errorResult("The agent of this run no longer exists");
      const named = nameTools(gate.toolsFor(agent));
      let name = request.params.name;
      let args = (request.params.arguments ?? {}) as Record<string, unknown>;
      if (name === TEAMBOT_MCP.searchTool) {
        const query = typeof args.query === "string" ? args.query : "";
        const limit = typeof args.limit === "number" ? Math.min(25, Math.max(1, Math.floor(args.limit))) : SEARCH_LIMIT;
        const nameOf = new Map(listed(named).map(([n, t]) => [t.id, n]));
        const hits = gate.search(agent, query, limit).flatMap((t) => {
          const n = nameOf.get(t.id);
          return n ? [toMcpTool(n, t, texts)] : [];
        });
        return { content: [{ type: "text", text: JSON.stringify(hits.map((h) => ({ name: h.name, description: h.description, inputSchema: h.inputSchema }))) }] };
      }
      if (name === TEAMBOT_MCP.callTool) {
        name = typeof args.name === "string" ? args.name : "";
        args = args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments) ? (args.arguments as Record<string, unknown>) : {};
      }
      const tool = named.get(name);
      if (!tool) return errorResult(`Unknown tool: ${name}`);
      let input = args;
      let changeProposalId: string | undefined;
      if (tool.requiresChangeProposal) {
        const { [CHANGE_PROPOSAL_FIELD]: proposalId, ...rest } = args;
        input = rest;
        if (typeof proposalId === "string" && proposalId) changeProposalId = proposalId;
      }
      const signals = [grant.signal, extra.signal].filter((s): s is AbortSignal => !!s);
      const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
      const call = {
        id: newId("tcl"),
        runId: grant.runId,
        agentId: agent.id,
        ...(grant.taskId ? { taskId: grant.taskId } : {}),
        toolId: tool.id,
        input,
        ...(changeProposalId ? { changeProposalId } : {}),
        at: nowIso(this.deps.now),
      };
      let result: ToolResult;
      try {
        result = await callWithApproval(gate, this.deps.approvals, call, { agent, runId: grant.runId, ...(grant.taskId ? { taskId: grant.taskId } : { chat: true }), ...(signal ? { signal } : {}) });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
      if (!result.ok) return errorResult(`${result.gate && result.gate !== "allowed" ? `[${result.gate}] ` : ""}${result.error ?? "Tool call failed"}`);
      return outputResult(result.output, call.id, texts);
    });
    return server;
  }
}

function toMcpTool(name: string, t: ToolDescriptor, texts: ServeTexts): Tool {
  let inputSchema = { type: "object", ...t.inputSchema } as Tool["inputSchema"];
  if (t.requiresChangeProposal) {
    const properties = { ...((inputSchema.properties as Record<string, unknown> | undefined) ?? {}), [CHANGE_PROPOSAL_FIELD]: { type: "string", description: texts.changeProposalField } };
    const required = [...new Set([...((inputSchema.required as string[] | undefined) ?? []), CHANGE_PROPOSAL_FIELD])];
    inputSchema = { ...inputSchema, properties, required };
  }
  const readOnly = t.action === "read" && !t.capabilities.some((c) => c !== "reads-untrusted");
  return { name, description: t.description, inputSchema, annotations: { title: t.name, readOnlyHint: readOnly } };
}

function rpcError(code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } });
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function outputResult(output: unknown, callId: string, texts: ServeTexts): CallToolResult {
  const idLine = { type: "text" as const, text: texts.callId.replace("{id}", callId) };
  const _meta = { [CALL_ID_META]: callId };
  if (output && typeof output === "object" && typeof (output as { text?: unknown }).text === "string") {
    const o = output as { text: string; structuredContent?: Record<string, unknown>; content?: unknown[] };
    const blocks = (o.content ?? []).filter((b): b is CallToolResult["content"][number] => !!b && typeof b === "object" && typeof (b as { type?: unknown }).type === "string" && !("omitted" in b));
    return { content: [{ type: "text", text: o.text }, ...blocks, idLine], ...(o.structuredContent ? { structuredContent: o.structuredContent } : {}), _meta };
  }
  const text = typeof output === "string" ? output : output === undefined ? "" : JSON.stringify(output, null, 2);
  return { content: [{ type: "text", text }, idLine], _meta };
}
