import { z } from "zod";
import type { AgentDefinition, McpServerConfig } from "@teambot/contracts";

export const IMPORT_SOURCES = ["claude-code", "claude-desktop", "cursor"] as const;
export type McpImportSource = (typeof IMPORT_SOURCES)[number];

/** Lower-case slug: the "<server>" part of "mcp:<server>:<tool>" and of an agent's "mcp:<server>" access entry. */
export const ServerId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, "lower-case letters, digits, '-' and '_' (max 48)");

const StringMap = z.record(z.string(), z.string());

// CONTRACT-PROPOSAL: McpServerConfig should carry these optional per-server settings, so the dashboard and the
// import flow can set them through the McpHub interface instead of this package's extended type.
export const McpServerSettings = z.object({
  id: ServerId,
  label: z.string().min(1).max(120),
  transport: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("stdio"), command: z.string().min(1), args: z.array(z.string()).optional(), env: StringMap.optional() }),
    z.object({ kind: z.literal("http"), url: z.url({ protocol: /^https?$/ }), headers: StringMap.optional() }),
  ]),
  enabled: z.boolean(),
  /** Where the definition came from. */
  source: z.enum(["manual", ...IMPORT_SOURCES]).optional(),
  /** Working directory for a stdio server. */
  cwd: z.string().optional(),
  /** http only: "auto" tries Streamable HTTP and falls back to the older SSE transport. */
  httpTransport: z.enum(["auto", "streamable", "sse"]).optional(),
  /** http only: false never starts an OAuth sign-in; an object pre-registers the OAuth client. */
  oauth: z.union([z.literal(false), z.object({ clientId: z.string().optional(), clientSecret: z.string().optional(), scope: z.string().optional() })]).optional(),
  /** false ignores the server's readOnlyHint, so every tool is labelled as changing things. */
  trustAnnotations: z.boolean().optional(),
  /** Defer this server's tools to tool search. Unset: deferred when the server has more tools than the threshold. */
  deferTools: z.boolean().optional(),
  /** Server-side tool names that are not registered in the gate. */
  disabledTools: z.array(z.string()).optional(),
  callTimeoutMs: z.number().int().positive().max(3_600_000).optional(),
});
export type McpServerSettings = z.infer<typeof McpServerSettings>;

export type McpServerInput = McpServerConfig | McpServerSettings;

export type McpServerState = "disabled" | "idle" | "connecting" | "connected" | "failed" | "needs-auth";

// CONTRACT-PROPOSAL: McpHub.status() for the dashboard (connection state per server, never secrets).
export interface McpServerStatus {
  id: string;
  label: string;
  state: McpServerState;
  /** Tools currently registered in the gate for this server. */
  toolCount: number;
  deferred: boolean;
  error?: string;
  /** Failed attempts since the last successful connection. */
  attempts: number;
  nextRetryAt?: string;
  connectedAt?: string;
  /** Set in state "needs-auth": open this in a browser to sign in. */
  authorizationUrl?: string;
  /** Last lines the stdio server wrote to stderr, secrets masked. */
  stderr?: string;
}

/** Who a TeamBot MCP session acts for: every call goes through the gate with this context. */
export interface RunContext {
  agent: AgentDefinition;
  runId: string;
  taskId?: string;
  /** Revokes the token when aborted. */
  signal?: AbortSignal;
  /** Token lifetime; default 12 hours. */
  ttlMs?: number;
}

// CONTRACT-PROPOSAL: McpHub.issueRunAccess(ctx) — serveTeamBotTools() only returns the endpoints; a driver also needs
// a per-run credential bound to runId/agentId to put in DriverRunRequest.mcpServers.
export interface RunAccess {
  token: string;
  /** Ready to put in DriverRunRequest.mcpServers: Streamable HTTP on loopback with the token as Bearer header. */
  http: McpServerConfig;
  /** Same, as a stdio command (for agents that only take stdio servers); the token travels in its env. */
  stdio: McpServerConfig;
  revoke(): void;
}

export interface ImportCandidate {
  source: McpImportSource;
  /** Name in the other tool's config. */
  name: string;
  /** File it was read from. */
  path: string;
  settings?: McpServerSettings;
  status: "new" | "exists" | "invalid";
  reason?: string;
}

export interface ImportReport {
  imported: string[];
  skipped: ImportCandidate[];
}

export interface ImportOptions {
  sources?: McpImportSource[];
  /** Overrides for tests: the home folder and %APPDATA%. */
  home?: string;
  appData?: string;
  platform?: NodeJS.Platform;
}
