import { fileURLToPath } from "node:url";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type { EventBus, Locale, McpHub, McpServerConfig, ToolGate, ToolHandler, Vault } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { ConfigStore, type ResolvedServer } from "./config-store.ts";
import { McpConnection, ServerUnavailableError, type ConnectionOptions, type TransportChoice } from "./connection.ts";
import { detectImports } from "./import.ts";
import { Loopback, send } from "./loopback.ts";
import { StoredOAuthProvider } from "./oauth.ts";
import { dbSecretStore, vaultSecretStore, type SecretStore } from "./secrets.ts";
import { TeamBotToolServer } from "./serve.ts";
import { messages, promptLoader } from "./text.ts";
import { DEFAULT_DEFER_THRESHOLD, isDeferred, shapeResult, toDescriptor, toolId, usableTools } from "./tools.ts";
import type { ImportCandidate, ImportOptions, ImportReport, McpServerInput, McpServerSettings, McpServerState, McpServerStatus, RunAccess, RunContext } from "./types.ts";

export const STDIO_ENTRY = fileURLToPath(new URL("../bin/teambot-mcp-stdio.mjs", import.meta.url));

export interface McpHubOptions {
  /** Per server: handshake + tools/list must finish within this. connectAll() waits at most this long. */
  startupTimeoutMs: number;
  /** Default per tool call (a server can override with callTimeoutMs). */
  callTimeoutMs: number;
  /** A server with more tools than this gets them all deferred (found through tool search). */
  deferThreshold: number;
  /** Servers starting at the same time. */
  maxConcurrentStarts: number;
  backoff: { initialMs: number; maxMs: number };
  /** Loopback listener for the TeamBot MCP endpoint and the OAuth callback. Port 0 picks a free port. */
  host: string;
  port: number;
  /** Node binary for the stdio entry (under Electron, ELECTRON_RUN_AS_NODE=1 is added to its env). */
  nodePath: string;
  promptsDir?: string;
}

export interface McpHubDeps {
  db: Db;
  /** Secrets (API keys, auth headers, OAuth tokens) go here. Without it they stay in this package's DB table. */
  vault?: Vault;
  /** For login.status, notification and system events. */
  events?: EventBus;
  /** Language of the OAuth callback page and notifications. Default "nl". */
  locale?: Locale;
  /** When apps/server handles the OAuth redirect itself (then it calls finishAuth); default: the loopback callback. */
  oauthRedirectUrl?: string;
  options?: Partial<McpHubOptions>;
  /** Tests: supply a transport for a server instead of spawning or dialing. */
  transportFactory?: (server: McpServerSettings) => Transport | undefined;
  /** Tests: fetch used for remote servers and OAuth. */
  fetch?: FetchLike;
}

/** McpHub plus what the dashboard, drivers and the OAuth flow need (see CONTRACT-PROPOSAL notes in types.ts). */
export interface TeamBotMcpHub extends McpHub {
  servers(): (McpServerConfig & McpServerSettings)[];
  upsert(cfg: McpServerInput): Promise<void>;
  status(id?: string): McpServerStatus[];
  /** Connects again now (also after changing a secret), skipping the backoff wait. */
  reconnect(id: string): Promise<McpServerStatus | undefined>;
  /** Starts an OAuth sign-in; open authorizationUrl in the user's browser. */
  startAuth(id: string): Promise<{ authorizationUrl?: string; status?: McpServerStatus }>;
  /** Completes a sign-in with the code from the redirect (called by the loopback callback or by apps/server). */
  finishAuth(id: string, code: string, state?: string): Promise<McpServerStatus | undefined>;
  issueRunAccess(ctx: RunContext): Promise<RunAccess>;
  revokeRun(runId: string): number;
  detectImports(opts?: ImportOptions): ImportCandidate[];
  importServers(opts?: ImportOptions): Promise<ImportReport>;
  close(): Promise<void>;
}

const DEFAULTS: McpHubOptions = {
  startupTimeoutMs: 15_000,
  callTimeoutMs: 120_000,
  deferThreshold: DEFAULT_DEFER_THRESHOLD,
  maxConcurrentStarts: 4,
  backoff: { initialMs: 1_000, maxMs: 300_000 },
  host: "127.0.0.1",
  port: 0,
  nodePath: process.execPath,
};

export function createMcpHub(deps: McpHubDeps): TeamBotMcpHub {
  const opts: McpHubOptions = { ...DEFAULTS, ...deps.options, backoff: { ...DEFAULTS.backoff, ...deps.options?.backoff } };
  const t = messages(deps.locale ?? "nl");
  const prompt = promptLoader(opts.promptsDir);
  let store: ConfigStore;
  const labelOf = (id: string): string => store.get(id)?.label ?? id;
  const secrets: SecretStore = deps.vault ? vaultSecretStore(deps.vault, (id) => `MCP: ${labelOf(id)}`, deps.events) : dbSecretStore(deps.db);
  store = new ConfigStore(deps.db, secrets);

  const conns = new Map<string, McpConnection>();
  const registered = new Map<string, Map<string, { json: string; deferred: boolean }>>();
  const authUrls = new Map<string, string>();
  const stateToServer = new Map<string, string>();
  const providers = new Map<string, StoredOAuthProvider>();
  const warned = new Set<string>();
  const loopback = new Loopback(opts.host, opts.port);
  const toolServer = new TeamBotToolServer(() => ({
    instructions: prompt("serve-instructions"),
    searchDescription: prompt("tool-search"),
    callDescription: prompt("tool-call"),
    changeProposalField: prompt("change-proposal-field"),
  }));
  const limit = limiter(opts.maxConcurrentStarts);
  const connOpts: ConnectionOptions = { startupTimeoutMs: opts.startupTimeoutMs, callTimeoutMs: opts.callTimeoutMs, backoff: opts.backoff };
  let gate: ToolGate | undefined;
  let serving: { httpUrl: string; stdioCommand: string[] } | undefined;

  loopback.route("/mcp", (req, res) => toolServer.handle(req, res));
  loopback.route("/oauth/callback", async (_req, res, url) => {
    const page = (status: number, text: string) => send(res, status, `<!doctype html><meta charset="utf-8"><title>TeamBot</title><p>${escapeHtml(text)}</p>`, "text/html; charset=utf-8");
    const state = url.searchParams.get("state") ?? "";
    const serverId = stateToServer.get(state);
    if (!serverId) return page(400, t("oauth.unknown"));
    const label = labelOf(serverId);
    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    if (error || !code) return page(400, t("oauth.failed", { label, error: (url.searchParams.get("error_description") ?? error ?? "no code").slice(0, 200) }));
    try {
      await hub.finishAuth(serverId, code, state);
      page(200, t("oauth.done", { label }));
    } catch (err) {
      page(400, t("oauth.failed", { label, error: err instanceof Error ? err.message.slice(0, 200) : "error" }));
    }
  });

  function system(level: "info" | "warn", message: string): void {
    deps.events?.publish({ type: "system", data: { level, message } });
  }

  function onState(id: string, prev: McpServerState, next: McpServerState, conn: McpConnection): void {
    const label = labelOf(id);
    if (next === "failed" && !warned.has(id)) {
      warned.add(id);
      system("warn", t("event.serverFailed", { label, error: conn.status().error ?? "?" }));
    } else if (next === "connected" && warned.delete(id)) {
      system("info", t("event.serverRecovered", { label }));
    } else if (next === "needs-auth" && prev !== "needs-auth") {
      // One needs-you per sign-in that is due, not one per engine restart while the user has not signed in yet.
      void secrets.setLoginStatus(id, "needs-login").catch(() => true).then((changed) => {
        if (changed) deps.events?.publish({ type: "notification", data: { title: t("notify.needsAuth.title", { label }), body: t("notify.needsAuth.body", { label }), priority: "normal", reason: "needs-you" } });
      });
    }
  }

  function connection(id: string): McpConnection {
    let conn = conns.get(id);
    if (!conn) {
      conn = new McpConnection(id, {
        resolve: () => store.resolve(id),
        transports: (server) => transportsFor(server),
        onTools: (tools) => {
          store.cacheTools(id, tools);
          syncTools(id, tools);
        },
        onState: (prev, next, c) => onState(id, prev, next, c),
        limit,
      }, connOpts);
      conns.set(id, conn);
    }
    return conn;
  }

  async function oauthProvider(s: McpServerSettings): Promise<StoredOAuthProvider> {
    const redirect = deps.oauthRedirectUrl ?? `${await loopback.start()}/oauth/callback`;
    const provider = new StoredOAuthProvider(s.id, s, secrets, redirect, {
      onRedirect: (url) => authUrls.set(s.id, url.toString()),
      onState: (state) => {
        for (const [k, v] of stateToServer) if (v === s.id) stateToServer.delete(k);
        stateToServer.set(state, s.id);
      },
      onTokens: () => {
        authUrls.delete(s.id);
        void secrets.setLoginStatus(s.id, "ok").catch(() => {});
      },
    });
    providers.set(s.id, provider);
    return provider;
  }

  async function transportsFor(resolved: ResolvedServer): Promise<TransportChoice[]> {
    const s = resolved.settings;
    if (deps.transportFactory) {
      const custom = deps.transportFactory(s);
      if (custom) return [{ make: () => custom }];
    }
    if (s.transport.kind === "stdio") {
      const { command, args, env } = s.transport;
      const childEnv = { ...platformEnv(), ...env };
      return [{ make: () => new StdioClientTransport({ command, args: args ?? [], env: childEnv, stderr: "pipe", ...(s.cwd ? { cwd: s.cwd } : {}) }) }];
    }
    const url = new URL(s.transport.url);
    const requestInit: RequestInit = { headers: s.transport.headers ?? {} };
    const authProvider = s.oauth === false ? undefined : await oauthProvider(s);
    const mode = s.httpTransport ?? "auto";
    const streamable: TransportChoice = {
      make: () => new StreamableHTTPClientTransport(url, { requestInit, authProvider, fetch: deps.fetch }),
      fallbackOn: (err) => mode === "auto" && err instanceof StreamableHTTPError && err.code !== 401 && err.code !== 403,
    };
    const sse: TransportChoice = { make: () => new SSEClientTransport(url, { requestInit, authProvider, fetch: deps.fetch }) };
    return mode === "sse" ? [sse] : mode === "streamable" ? [streamable] : [streamable, sse];
  }

  function handlerFor(serverId: string, toolName: string): ToolHandler {
    return async (input, ctx) => {
      const conn = conns.get(serverId);
      if (!conn) throw new ServerUnavailableError(`MCP server "${serverId}" is not connected`);
      const timeoutMs = store.get(serverId)?.callTimeoutMs;
      const res = await conn.callTool(toolName, input, { ...(ctx.signal ? { signal: ctx.signal } : {}), ...(timeoutMs ? { timeoutMs } : {}) });
      return shapeResult(res);
    };
  }

  function syncTools(serverId: string, tools: Tool[]): void {
    const s = store.get(serverId);
    if (!s || !gate) return;
    const usable = usableTools(s, tools);
    const deferred = isDeferred(s, usable.length, opts.deferThreshold);
    const next = new Map(usable.map((tool) => [toolId(s.id, tool.name), { tool, descriptor: toDescriptor(s, tool, deferred) }]));
    const current = registered.get(serverId) ?? new Map<string, { json: string; deferred: boolean }>();
    for (const id of [...current.keys()]) {
      if (next.has(id)) continue;
      gate.unregister(id);
      current.delete(id);
    }
    for (const [id, { tool, descriptor }] of next) {
      const json = JSON.stringify(descriptor);
      if (current.get(id)?.json === json) continue;
      try {
        if (current.has(id)) gate.unregister(id);
        current.delete(id);
        gate.register(descriptor, handlerFor(serverId, tool.name));
        current.set(id, { json, deferred });
      } catch {
        // One tool the gate refuses (e.g. a bad schema) must not take the server's other tools down.
      }
    }
    registered.set(serverId, current);
  }

  function unregisterAll(serverId: string): void {
    const current = registered.get(serverId);
    if (current && gate) for (const id of current.keys()) gate.unregister(id);
    registered.delete(serverId);
  }

  async function disconnect(id: string): Promise<void> {
    const conn = conns.get(id);
    if (conn) await conn.stop();
    unregisterAll(id);
    authUrls.delete(id);
    warned.delete(id);
  }

  function statusOf(s: McpServerSettings): McpServerStatus {
    const conn = conns.get(s.id);
    const base = conn?.status() ?? { state: (s.enabled ? "idle" : "disabled") as McpServerState, attempts: 0 };
    const tools = registered.get(s.id);
    const out: McpServerStatus = {
      id: s.id,
      label: s.label,
      ...base,
      state: s.enabled ? base.state : "disabled",
      toolCount: tools?.size ?? 0,
      deferred: [...(tools?.values() ?? [])].some((x) => x.deferred),
    };
    const authUrl = authUrls.get(s.id);
    if (out.state === "needs-auth" && authUrl) out.authorizationUrl = authUrl;
    return out;
  }

  const hub: TeamBotMcpHub = {
    servers() {
      return store.list();
    },

    async upsert(cfg) {
      const prev = store.get(cfg.id);
      const { settings, secretsChanged } = await store.save(cfg);
      if (!gate) return;
      if (!settings.enabled) return disconnect(settings.id);
      const conn = connection(settings.id);
      const connectionChanged = !prev || !prev.enabled || secretsChanged
        || JSON.stringify([prev.transport, prev.cwd, prev.httpTransport, prev.oauth]) !== JSON.stringify([settings.transport, settings.cwd, settings.httpTransport, settings.oauth]);
      if (connectionChanged || conn.currentState === "disabled" || conn.currentState === "idle") {
        void conn.restart();
      } else {
        syncTools(settings.id, store.cachedTools(settings.id));
      }
    },

    async remove(id) {
      await disconnect(id);
      conns.delete(id);
      providers.delete(id);
      for (const [k, v] of stateToServer) if (v === id) stateToServer.delete(k);
      await store.remove(id);
    },

    async connectAll(g) {
      if (gate && gate !== g) {
        for (const id of [...registered.keys()]) unregisterAll(id);
      }
      gate = g;
      const enabled = store.list().filter((s) => s.enabled);
      for (const s of enabled) {
        if (!registered.has(s.id)) {
          const cached = store.cachedTools(s.id);
          if (cached.length) syncTools(s.id, cached);
        }
      }
      const starts = enabled.map((s) => connection(s.id).start());
      await Promise.race([Promise.allSettled(starts), delay(opts.startupTimeoutMs)]);
    },

    async serveTeamBotTools(g) {
      toolServer.setGate(g);
      const origin = await loopback.start();
      serving = { httpUrl: `${origin}/mcp`, stdioCommand: [opts.nodePath, STDIO_ENTRY] };
      return { ...serving, stdioCommand: [...serving.stdioCommand] };
    },

    status(id) {
      return store.list().filter((s) => id === undefined || s.id === id).map(statusOf);
    },

    async reconnect(id) {
      const s = store.get(id);
      if (!s) return undefined;
      if (s.enabled && gate) await connection(id).restart();
      return statusOf(s);
    },

    async startAuth(id) {
      const resolved = await store.resolve(id);
      if (!resolved) throw new Error(`unknown MCP server "${id}"`);
      const s = resolved.settings;
      if (s.transport.kind !== "http" || s.oauth === false) throw new Error(`MCP server "${id}" does not use OAuth`);
      const provider = await oauthProvider(s);
      authUrls.delete(id);
      const result = await auth(provider, { serverUrl: s.transport.url, ...(deps.fetch ? { fetchFn: deps.fetch } : {}) });
      if (result === "AUTHORIZED") {
        const status = await hub.reconnect(id);
        return status ? { status } : {};
      }
      const authorizationUrl = authUrls.get(id);
      if (s.enabled && gate && connection(id).currentState !== "connected") connection(id).needsAuth("sign-in required");
      return authorizationUrl ? { authorizationUrl } : {};
    },

    async finishAuth(id, code, state) {
      const resolved = await store.resolve(id);
      if (!resolved || resolved.settings.transport.kind !== "http") throw new Error(`unknown MCP server "${id}"`);
      const provider = providers.get(id) ?? (await oauthProvider(resolved.settings));
      if (state !== undefined) {
        const expected = await provider.expectedState();
        if (!expected || expected !== state) throw new Error("sign-in state does not match");
      }
      const result = await auth(provider, { serverUrl: resolved.settings.transport.url, authorizationCode: code, ...(deps.fetch ? { fetchFn: deps.fetch } : {}) });
      if (result !== "AUTHORIZED") throw new Error("sign-in was not completed");
      if (state) stateToServer.delete(state);
      authUrls.delete(id);
      return hub.reconnect(id);
    },

    async issueRunAccess(ctx) {
      if (!serving) throw new Error("serveTeamBotTools() must be called before issuing run access");
      const { token, revoke } = toolServer.issue(ctx);
      const env: Record<string, string> = { TEAMBOT_MCP_URL: serving.httpUrl, TEAMBOT_MCP_TOKEN: token };
      if (process.versions.electron && opts.nodePath === process.execPath) env.ELECTRON_RUN_AS_NODE = "1";
      const [command, ...args] = serving.stdioCommand;
      return {
        token,
        revoke,
        http: { id: "teambot", label: "TeamBot", enabled: true, transport: { kind: "http", url: serving.httpUrl, headers: { Authorization: `Bearer ${token}` } } },
        stdio: { id: "teambot", label: "TeamBot", enabled: true, transport: { kind: "stdio", command: command!, args, env } },
      };
    },

    revokeRun(runId) {
      return toolServer.revokeRun(runId);
    },

    detectImports(importOpts) {
      return detectImports(store.list(), importOpts);
    },

    async importServers(importOpts) {
      const candidates = detectImports(store.list(), importOpts);
      const imported: string[] = [];
      const skipped: ImportCandidate[] = [];
      for (const c of candidates) {
        if (c.status !== "new" || !c.settings) {
          skipped.push(c);
          continue;
        }
        await store.save({ ...c.settings, enabled: false });
        imported.push(c.settings.id);
      }
      return { imported, skipped };
    },

    async close() {
      toolServer.revokeAll();
      await Promise.allSettled([...conns.values()].map((c) => c.stop()));
      await loopback.close();
      serving = undefined;
    },
  };
  return hub;
}

/**
 * Stdio servers get the SDK's minimal inherited environment plus these non-secret Windows variables that npx/uvx
 * launchers need; the engine's own keys and tokens are never passed on.
 */
const WINDOWS_ENV = ["PATHEXT", "COMSPEC", "WINDIR", "PROGRAMDATA", "PROGRAMFILES(X86)", "COMMONPROGRAMFILES", "NUMBER_OF_PROCESSORS", "OS", "TMP"];

function platformEnv(): Record<string, string> {
  if (process.platform !== "win32") return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && WINDOWS_ENV.includes(key.toUpperCase())) out[key] = value;
  }
  return out;
}

export function limiter(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const queue: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= max) await new Promise<void>((resolve) => queue.push(resolve));
    else active++;
    try {
      return await fn();
    } finally {
      const next = queue.shift();
      if (next) next();
      else active--;
    }
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
