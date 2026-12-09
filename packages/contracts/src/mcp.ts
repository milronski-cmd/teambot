import { z } from "zod";

/**
 * An MCP server TeamBot connects to. Its tools are registered in the ToolGate as "mcp:<id>:<tool>"; agents get a
 * whole server with the access entry "mcp:<id>". Secret env values and headers are stored in the vault; the config
 * keeps "vault:<loginId>#<field>" pointers instead.
 */
export const McpServerConfig = z.object({
  /** Lower-case slug: the "<server>" part of tool ids. "teambot" is reserved for TeamBot's own server. */
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
  label: z.string().min(1).max(120),
  transport: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("stdio"), command: z.string().min(1), args: z.array(z.string()).optional(), env: z.record(z.string(), z.string()).optional() }),
    z.object({ kind: z.literal("http"), url: z.string(), headers: z.record(z.string(), z.string()).optional() }),
  ]),
  enabled: z.boolean(),
  source: z.enum(["manual", "claude-code", "claude-desktop", "cursor"]).optional(),
  /** Working directory of a stdio server. */
  cwd: z.string().optional(),
  /** http only: "auto" tries Streamable HTTP and falls back to SSE. */
  httpTransport: z.enum(["auto", "streamable", "sse"]).optional(),
  /** http only: false never starts an OAuth sign-in; an object pre-registers the OAuth client. */
  oauth: z.union([z.literal(false), z.object({ clientId: z.string().optional(), clientSecret: z.string().optional(), scope: z.string().optional() })]).optional(),
  /** false ignores the server's readOnlyHint, so every tool is labelled as changing things. */
  trustAnnotations: z.boolean().optional(),
  /** Defer this server's tools to tool search. Unset: deferred above the hub's threshold (default 20 tools). */
  deferTools: z.boolean().optional(),
  /** Server-side tool names that are not registered in the gate. */
  disabledTools: z.array(z.string()).optional(),
  /** true: every non-read-only tool of this server requires a change proposal (change ledger); a list: only those tools. */
  requireChangeProposal: z.union([z.boolean(), z.array(z.string())]).optional(),
  callTimeoutMs: z.number().int().positive().max(3_600_000).optional(),
});
export type McpServerConfig = z.infer<typeof McpServerConfig>;

export const McpServerStatus = z.object({
  id: z.string(),
  label: z.string(),
  state: z.enum(["disabled", "idle", "connecting", "connected", "failed", "needs-auth"]),
  /** Tools currently registered in the gate for this server. */
  toolCount: z.number().int(),
  deferred: z.boolean(),
  error: z.string().optional(),
  attempts: z.number().int().default(0),
  nextRetryAt: z.string().optional(),
  connectedAt: z.string().optional(),
  /** Set in state "needs-auth": open it in a browser to sign in (the hub runs the loopback callback). */
  authorizationUrl: z.string().optional(),
  /** Last stderr lines of a stdio server, secrets masked. */
  stderr: z.string().optional(),
});
export type McpServerStatus = z.infer<typeof McpServerStatus>;

/**
 * TeamBot's own MCP server for CLI agents (McpHub.serveTeamBotTools + issueRunAccess). Run scoping uses one
 * credential: a per-run bearer token that maps to { agent, runId, taskId } inside the hub. The MCP server never
 * trusts ids sent by the client. HTTP: header "Authorization: Bearer <token>". stdio: the proxy command reads
 * TEAMBOT_MCP_URL and TEAMBOT_MCP_TOKEN from its env (set in the McpServerConfig the hub returns).
 * Tool names on the MCP side are mcpToolName(gateToolId); a CLI reports them back as "mcp:teambot:<name>", which is
 * how the engine knows the call already went through the gate (and was traced by it).
 */
export const TEAMBOT_MCP = {
  serverId: "teambot",
  env: { url: "TEAMBOT_MCP_URL", token: "TEAMBOT_MCP_TOKEN" },
  header: "authorization",
  toolIdPrefix: "mcp:teambot:",
  searchTool: "teambot_tool_search",
  callTool: "teambot_tool_call",
} as const;

/** MCP-safe name of a gate tool id: ":" -> "__", other unsafe characters -> "_", max 64 (long names end in a hash). */
export const MCP_TOOL_NAME_MAX = 64;
