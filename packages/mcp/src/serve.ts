import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { newId, nowIso, type ToolDescriptor, type ToolGate, type ToolResult } from "@teambot/contracts";
import { BodyTooLarge, readBody, send } from "./loopback.ts";
import type { RunContext } from "./types.ts";

export const SEARCH_TOOL = "teambot_tool_search";
export const CALL_TOOL = "teambot_tool_call";
export const CHANGE_PROPOSAL_FIELD = "teambotChangeProposalId";
const MAX_NAME = 56;
const MAX_BODY = 4 * 1024 * 1024;
const DEFAULT_TTL_MS = 12 * 60 * 60 * 1000;
const SEARCH_LIMIT = 10;

interface Grant {
  ctx: RunContext;
  expiresAt: number;
  revoke: () => void;
}

export interface ServeTexts {
  instructions: string;
  searchDescription: string;
  callDescription: string;
  changeProposalField: string;
}

const hashToken = (token: string): string => createHash("sha256").update(token).digest("hex");

/**
 * MCP-safe tool name for a gate tool id: agent CLIs prefix it (e.g. "mcp__teambot__") and model APIs accept only
 * [A-Za-z0-9_-] up to 64 characters, so "mcp:github:create_issue" becomes "mcp__github__create_issue".
 */
export function mcpToolName(toolId: string): string {
  const clean = toolId.replace(/:/g, "__").replace(/[^A-Za-z0-9_-]/g, "_");
  if (clean.length <= MAX_NAME) return clean;
  const hash = createHash("sha256").update(toolId).digest("hex").slice(0, 8);
  return `${clean.slice(0, MAX_NAME - 9)}_${hash}`;
}

/** Name <-> gate tool for one agent's tool list; deterministic, so names are stable within and across sessions. */
export function nameTools(tools: ToolDescriptor[]): Map<string, ToolDescriptor> {
  const byName = new Map<string, ToolDescriptor>();
  for (const t of [...tools].sort((a, b) => a.id.localeCompare(b.id))) {
    let name = mcpToolName(t.id);
    for (let n = 2; byName.has(name) || name === SEARCH_TOOL || name === CALL_TOOL; n++) name = `${mcpToolName(t.id).slice(0, MAX_NAME - 4)}_${n}`;
    byName.set(name, t);
  }
  return byName;
}

/**
 * TeamBot's own tools as an MCP server for agent CLIs. Each request carries a per-run bearer token; the token maps to
 * the run's agent context and every call goes through gate.call with it, so access lists, policies, budgets and
 * approvals apply exactly as for TeamBot's own runtime.
 */
export class TeamBotToolServer {
  private gate: ToolGate | undefined;
  private grants = new Map<string, Grant>();
  private texts: () => ServeTexts;

  constructor(texts: () => ServeTexts) {
    this.texts = texts;
  }

  setGate(gate: ToolGate): void {
    this.gate = gate;
  }

  issue(ctx: RunContext): { token: string; revoke: () => void } {
    const now = Date.now();
    for (const g of [...this.grants.values()]) if (g.expiresAt <= now) g.revoke();
    const token = randomBytes(32).toString("base64url");
    const key = hashToken(token);
    const onAbort = () => revoke();
    const revoke = () => {
      this.grants.delete(key);
      ctx.signal?.removeEventListener("abort", onAbort);
    };
    this.grants.set(key, { ctx, expiresAt: now + (ctx.ttlMs ?? DEFAULT_TTL_MS), revoke });
    if (ctx.signal?.aborted) revoke();
    else ctx.signal?.addEventListener("abort", onAbort, { once: true });
    return { token, revoke };
  }

  revokeRun(runId: string): number {
    let n = 0;
    for (const g of [...this.grants.values()]) {
      if (g.ctx.runId === runId) {
        g.revoke();
        n++;
      }
    }
    return n;
  }

  revokeAll(): void {
    for (const g of [...this.grants.values()]) g.revoke();
  }

  private grantFor(req: IncomingMessage): Grant | undefined {
    const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? "");
    if (!m?.[1]) return undefined;
    const grant = this.grants.get(hashToken(m[1]));
    if (!grant) return undefined;
    if (grant.expiresAt <= Date.now()) {
      grant.revoke();
      return undefined;
    }
    return grant;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const grant = this.grantFor(req);
    if (!grant || !this.gate) {
      return send(res, 401, JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Unauthorized" } }), "application/json", { "www-authenticate": "Bearer" });
    }
    if (req.method !== "POST") {
      return send(res, 405, JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Method not allowed" } }), "application/json", { allow: "POST" });
    }
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req, MAX_BODY));
    } catch (err) {
      const tooLarge = err instanceof BodyTooLarge;
      return send(res, tooLarge ? 413 : 400, JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: tooLarge ? "Request too large" : "Parse error" } }), "application/json");
    }
    const server = this.serverFor(this.gate, grant.ctx);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  private serverFor(gate: ToolGate, ctx: RunContext): Server {
    const texts = this.texts();
    const server = new Server({ name: "teambot", version: "5.0.0" }, { capabilities: { tools: {} }, instructions: texts.instructions });
    const catalog = () => nameTools(gate.toolsFor(ctx.agent));

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      const named = catalog();
      const tools: Tool[] = [];
      let deferred = 0;
      for (const [name, t] of named) {
        if (t.deferred) deferred++;
        else tools.push(toMcpTool(name, t, texts));
      }
      if (deferred > 0) {
        tools.push(
          { name: SEARCH_TOOL, description: texts.searchDescription, inputSchema: { type: "object", properties: { query: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 25 } }, required: ["query"] }, annotations: { readOnlyHint: true } },
          { name: CALL_TOOL, description: texts.callDescription, inputSchema: { type: "object", properties: { name: { type: "string" }, arguments: { type: "object" } }, required: ["name"] } },
        );
      }
      return { tools };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
      const named = catalog();
      let name = request.params.name;
      let args = (request.params.arguments ?? {}) as Record<string, unknown>;
      if (name === SEARCH_TOOL) {
        const query = typeof args.query === "string" ? args.query : "";
        const limit = typeof args.limit === "number" ? Math.min(25, Math.max(1, Math.floor(args.limit))) : SEARCH_LIMIT;
        const hits = searchTools(named, query, limit).map(([n, t]) => toMcpTool(n, t, texts));
        return { content: [{ type: "text", text: JSON.stringify(hits.map((h) => ({ name: h.name, description: h.description, inputSchema: h.inputSchema }))) }] };
      }
      if (name === CALL_TOOL) {
        name = typeof args.name === "string" ? args.name : "";
        args = args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments) ? (args.arguments as Record<string, unknown>) : {};
      }
      const tool = named.get(name);
      if (!tool) return errorResult(`Unknown tool: ${name}`);
      const { [CHANGE_PROPOSAL_FIELD]: proposalId, ...input } = args;
      let result: ToolResult;
      try {
        result = await gate.call(
          {
            id: newId("tcl"),
            runId: ctx.runId,
            agentId: ctx.agent.id,
            taskId: ctx.taskId,
            toolId: tool.id,
            input,
            changeProposalId: typeof proposalId === "string" ? proposalId : undefined,
            at: nowIso(),
          },
          { agent: ctx.agent, runId: ctx.runId, taskId: ctx.taskId, signal: extra.signal },
        );
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
      if (!result.ok) return errorResult(`${result.gate && result.gate !== "allowed" ? `[${result.gate}] ` : ""}${result.error ?? "Tool call failed"}`);
      return outputResult(result.output);
    });
    return server;
  }
}

function toMcpTool(name: string, t: ToolDescriptor, texts: ServeTexts): Tool {
  let inputSchema = { type: "object", ...t.inputSchema } as Tool["inputSchema"];
  if (t.requiresChangeProposal) {
    const properties = { ...((inputSchema.properties as Record<string, unknown> | undefined) ?? {}), [CHANGE_PROPOSAL_FIELD]: { type: "string", description: texts.changeProposalField } };
    inputSchema = { ...inputSchema, properties };
  }
  const readOnly = t.action === "read" && !t.capabilities.some((c) => c !== "reads-untrusted");
  return { name, description: t.description, inputSchema, annotations: { title: t.name, readOnlyHint: readOnly } };
}

export function searchTools(named: Map<string, ToolDescriptor>, query: string, limit: number): [string, ToolDescriptor][] {
  const terms = query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1);
  if (terms.length === 0) return [];
  const scored: { score: number; entry: [string, ToolDescriptor] }[] = [];
  for (const entry of named) {
    const [name, t] = entry;
    const idText = `${name} ${t.id} ${t.name}`.toLowerCase();
    const desc = t.description.toLowerCase();
    let score = 0;
    for (const term of terms) {
      if (idText.includes(term)) score += 3;
      if (desc.includes(term)) score += 1;
    }
    if (score > 0) scored.push({ score, entry });
  }
  return scored.sort((a, b) => b.score - a.score || a.entry[0].localeCompare(b.entry[0])).slice(0, limit).map((s) => s.entry);
}

function errorResult(text: string): CallToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function outputResult(output: unknown): CallToolResult {
  if (output && typeof output === "object" && typeof (output as { text?: unknown }).text === "string") {
    const o = output as { text: string; structuredContent?: Record<string, unknown>; content?: unknown[] };
    const blocks = (o.content ?? []).filter((b): b is CallToolResult["content"][number] => !!b && typeof b === "object" && typeof (b as { type?: unknown }).type === "string" && !("omitted" in b));
    return { content: [{ type: "text", text: o.text }, ...blocks], ...(o.structuredContent ? { structuredContent: o.structuredContent } : {}) };
  }
  const text = typeof output === "string" ? output : output === undefined ? "" : JSON.stringify(output, null, 2);
  return { content: [{ type: "text", text }] };
}
