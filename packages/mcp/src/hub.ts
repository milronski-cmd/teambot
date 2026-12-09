import { fileURLToPath } from "node:url";
import { auth } from "@modelcontextprotocol/sdk/client/auth.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike, Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  ServiceError,
  systemClock,
  TEAMBOT_MCP,
  type AgentRegistry,
  type ApprovalService,
  type Clock,
  type EventBus,
  type Locale,
  type McpHub,
  type McpRunAccess,
  type McpServerConfig,
  type McpServerStatus,
  type Notifier,
  type ToolGate,
  type ToolHandler,
  type Vault,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { ConfigStore, type ResolvedServer } from "./config-store.ts";
import { McpConnection, ServerUnavailableError, type ConnectionOptions, type TransportChoice } from "./connection.ts";
import { detectImports } from "./import.ts";
import { mergeEnv, resolveLaunch } from "./launch.ts";
import { Loopback, send } from "./loopback.ts";
import { StoredOAuthProvider } from "./oauth.ts";
import { ServerSecrets } from "./secrets.ts";
import { TeamBotToolServer } from "./serve.ts";
import { TreeStdioTransport } from "./stdio.ts";
import { messages, promptLoader } from "./text.ts";
import { definitionHash, DEFAULT_DEFER_THRESHOLD, describeMcpCall, isDeferred, shapeResult, toDescriptor, toolId, usableTools } from "./tools.ts";
import type { ImportCandidate, ImportOptions, ImportReport, McpServerState } from "./types.ts";

export const STDIO_ENTRY = fileURLToPath(new URL("../bin/teambot-mcp-stdio.mjs", import.meta.url));

/** Loopback names that must never go through an HTTP(S) proxy. */
export const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"] as const;

export interface McpHubOptions {
  /** Per server: handshake + tools/list must finish within this. connectAll() waits at most this long. */
  startupTimeoutMs: number;
  /** Default per tool call (a server can override with callTimeoutMs); also the descriptor's gate timeout. */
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
  /** Secrets (API keys, auth headers, secret args and query values, OAuth client secrets and tokens): one login per server. */
  vault: Vault;
  /** mcp.status on every meaningful status change (not on each background retry). */
  events?: EventBus;
  /** Registry the TeamBot MCP server reads the run's agent from on every request. Required for serveTeamBotTools. */
  agents?: Pick<AgentRegistry, "get">;
  /** Approvals the TeamBot MCP server waits on (callWithApproval). Required for serveTeamBotTools. */
  approvals?: Pick<ApprovalService, "waitFor">;
  /** needs-you alerts: a server waits for sign-in, or tools changed their definition and are held. */
  notifier?: Pick<Notifier, "notify">;
  now?: Clock;
  /**
   * Settings.locale: a getter, read each time a text is written (a fixed value is fine for tests). The language of the
   * OAuth callback page, notifications and held-tool notes (CONTRACT-DECISIONS section 16). Default "nl".
   */
  locale?: Locale | (() => Locale);
  /** When apps/server handles the OAuth redirect itself (then it calls finishAuth); default: the loopback callback. */
  oauthRedirectUrl?: string;
  options?: Partial<McpHubOptions>;
  /** Tests: supply a transport for a server instead of spawning or dialing. */
  transportFactory?: (server: McpServerConfig) => Transport | undefined;
  /** Tests: fetch used for remote servers and OAuth. */
  fetch?: FetchLike;
}

/** McpHub plus what only the composition root calls (OAuth redirect handled by the app, import, lifecycle). */
export interface TeamBotMcpHub extends McpHub {
  /** Connects again now (also after changing a secret), skipping the backoff wait. */
  reconnect(id: string): Promise<McpServerStatus>;
  /** Completes a sign-in with the code and state from the redirect (the loopback callback calls it too). */
  finishAuth(id: string, code: string, state: string): Promise<McpServerStatus>;
  detectImports(opts?: ImportOptions): ImportCandidate[];
  importServers(opts?: ImportOptions): Promise<ImportReport>;
  /** Revokes every TeamBot MCP token, stops every server (stdio servers as a process tree) and the loopback. */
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

const notFound = (id: string): ServiceError => new ServiceError("not-found", 404, `unknown MCP server "${id}"`);

export function createMcpHub(deps: McpHubDeps): TeamBotMcpHub {
  const opts: McpHubOptions = { ...DEFAULTS, ...deps.options, backoff: { ...DEFAULTS.backoff, ...deps.options?.backoff } };
  const now = deps.now ?? systemClock;
  const tables = new Map<Locale, ReturnType<typeof messages>>();
  const t = (key: string, vars?: Record<string, string>): string => {
    const loc = (typeof deps.locale === "function" ? deps.locale() : deps.locale) ?? "nl";
    let m = tables.get(loc);
    if (!m) tables.set(loc, (m = messages(loc)));
    return m(key, vars);
  };
  const prompt = promptLoader(opts.promptsDir);
  const labelOf = (id: string): string => store.get(id)?.label ?? id;
  const secrets = new ServerSecrets(deps.vault, (id) => `MCP: ${labelOf(id)}`, now);
  const store = new ConfigStore(deps.db, secrets, now);

  const conns = new Map<string, McpConnection>();
  const registered = new Map<string, Map<string, { json: string; deferred: boolean }>>();
  const held = new Map<string, string[]>();
  const authUrls = new Map<string, string>();
  const authorizing = new Set<string>();
  const stateToServer = new Map<string, string>();
  const published = new Map<string, string>();
  const publishing = new Set<string>();
  const loopback = new Loopback(opts.host, opts.port);
  const toolServer = new TeamBotToolServer({
    agents: deps.agents ?? { get: () => undefined },
    approvals: deps.approvals ?? { waitFor: () => Promise.reject(new Error("no approval service")) },
    now,
    texts: () => ({
      instructions: prompt("serve-instructions"),
      searchDescription: prompt("tool-search"),
      callDescription: prompt("tool-call"),
      changeProposalField: prompt("change-proposal-field"),
      callId: prompt("call-id"),
    }),
  });
  const limit = limiter(opts.maxConcurrentStarts);
  const connOpts: ConnectionOptions = { startupTimeoutMs: opts.startupTimeoutMs, callTimeoutMs: opts.callTimeoutMs, backoff: opts.backoff, now };
  let gate: ToolGate | undefined;
  let serving: { httpUrl: string; stdioCommand: string[] } | undefined;

  loopback.route("/mcp", (req, res) => toolServer.handle(req, res));
  loopback.route("/oauth/callback", async (_req, res, url) => {
    const page = (status: number, text: string) => send(res, status, `<!doctype html><meta charset="utf-8"><title>TeamBot</title><p>${escapeHtml(text)}</p>`, "text/html; charset=utf-8");
    const state = url.searchParams.get("state") ?? "";
    const serverId = state ? (stateToServer.get(state) ?? (await serverForState(state))) : undefined;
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

  /** After a restart the in-memory map is empty: the state is still in the vault. */
  async function serverForState(state: string): Promise<string | undefined> {
    for (const s of store.list()) {
      if (s.transport.kind === "http" && (await secrets.get(s.id))["oauth.state"] === state) return s.id;
    }
    return undefined;
  }

  function notify(title: string, body: string): void {
    try {
      deps.notifier?.notify({ title, body, priority: "normal", reason: "needs-you" });
    } catch {
      // A notifier failure must not break a connection attempt.
    }
  }

  /**
   * One mcp.status per meaningful change; a background retry (failed -> connecting -> failed) publishes nothing.
   * Changes in the same tick (connected + its tools) are published once.
   */
  function publishStatus(id: string): void {
    if (!deps.events || publishing.has(id)) return;
    publishing.add(id);
    queueMicrotask(() => {
      publishing.delete(id);
      publishNow(id);
    });
  }

  function publishNow(id: string): void {
    const s = store.get(id);
    if (!s || !deps.events) return;
    const st = statusOf(s);
    const signature = JSON.stringify([st.state, st.toolCount, st.deferred, st.authorizationUrl ?? null, st.state === "failed" ? null : (st.error ?? null)]);
    if (published.get(id) === signature) return;
    published.set(id, signature);
    deps.events.publish({ type: "mcp.status", data: st });
  }

  function onState(id: string, prev: McpServerState, next: McpServerState): void {
    if (next === "needs-auth" && prev !== "needs-auth") {
      const label = labelOf(id);
      // One needs-you per sign-in that is due, not one per engine restart while the person has not signed in yet.
      void secrets
        .setLoginStatus(id, "needs-login")
        .catch(() => true)
        .then((changed) => {
          if (changed) notify(t("notify.needsAuth.title", { label }), t("notify.needsAuth.body", { label }));
        });
    }
    if (next === "connecting" && prev === "failed") return;
    publishStatus(id);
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
        onState: (prev, next) => onState(id, prev, next),
        limit,
      }, connOpts);
      conns.set(id, conn);
    }
    return conn;
  }

  async function oauthProvider(s: McpServerConfig, interactive: boolean): Promise<StoredOAuthProvider> {
    const redirect = deps.oauthRedirectUrl ?? `${await loopback.start()}/oauth/callback`;
    return new StoredOAuthProvider(s.id, s, secrets, redirect, {
      onRedirect: (url) => {
        authUrls.set(s.id, url.toString());
        publishStatus(s.id);
      },
      onState: (state) => {
        for (const [k, v] of stateToServer) if (v === s.id) stateToServer.delete(k);
        stateToServer.set(state, s.id);
      },
      onTokens: () => {
        authUrls.delete(s.id);
        void secrets.setLoginStatus(s.id, "ok").catch(() => {});
      },
      signInOpen: () => authUrls.has(s.id) || authorizing.has(s.id),
    }, interactive);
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
      const launch = resolveLaunch(command, args ?? [], mergeEnv(process.env, childEnv), s.cwd ? { cwd: s.cwd } : {});
      const spawnEnv = { ...childEnv, ...launch.env };
      return [{ make: () => new TreeStdioTransport({ command: launch.command, args: launch.args, env: spawnEnv, stderr: "pipe", ...(s.cwd ? { cwd: s.cwd } : {}) }) }];
    }
    const url = new URL(s.transport.url);
    const requestInit: RequestInit = { headers: s.transport.headers ?? {} };
    const authProvider = s.oauth === false ? undefined : await oauthProvider(s, false);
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

  /**
   * Registers the server's tools in the gate. Rug-pull guard: the first definition of each tool is pinned; a later
   * listing with another description, schema or annotations holds that tool out of the gate until the person saves
   * the server again (upsert), with one needs-you alert per change.
   */
  function syncTools(serverId: string, tools: Tool[]): void {
    const s = store.get(serverId);
    if (!s || !gate) return;
    const usable = usableTools(s, tools);
    const deferred = isDeferred(s, usable.length, opts.deferThreshold);
    const pins = store.pins(serverId);
    const heldNow: string[] = [];
    let newlyHeld = false;
    const next = new Map<string, { tool: Tool; descriptor: ReturnType<typeof toDescriptor> }>();
    for (const tool of usable) {
      const hash = definitionHash(tool);
      const pin = pins.get(tool.name);
      if (!pin) store.pin(serverId, tool.name, hash);
      else if (pin.hash !== hash) {
        heldNow.push(tool.name);
        if (pin.pendingHash !== hash) {
          store.setPending(serverId, tool.name, hash);
          newlyHeld = true;
        }
        continue;
      } else if (pin.pendingHash) store.setPending(serverId, tool.name, undefined);
      next.set(toolId(s.id, tool.name), { tool, descriptor: toDescriptor(s, tool, deferred, opts.callTimeoutMs) });
    }
    if (heldNow.length) held.set(serverId, heldNow);
    else held.delete(serverId);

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
        gate.register(descriptor, handlerFor(serverId, tool.name), { describeCall: describeMcpCall(s, tool) });
        current.set(id, { json, deferred });
      } catch {
        // One tool the gate refuses (e.g. a bad schema) must not take the server's other tools down.
      }
    }
    registered.set(serverId, current);
    if (newlyHeld) {
      const label = labelOf(serverId);
      notify(t("notify.toolsHeld.title", { label }), t("notify.toolsHeld.body", { label, tools: heldNow.join(", ") }));
    }
    publishStatus(serverId);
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
    held.delete(id);
    authUrls.delete(id);
  }

  function statusOf(s: McpServerConfig): McpServerStatus {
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
    const heldTools = held.get(s.id);
    if (heldTools?.length && !out.error) out.error = t("status.toolsHeld", { count: String(heldTools.length), tools: heldTools.join(", ") });
    return out;
  }

  function statusById(id: string): McpServerStatus {
    const s = store.get(id);
    if (!s) throw notFound(id);
    return statusOf(s);
  }

  const hub: TeamBotMcpHub = {
    servers() {
      return store.list();
    },

    status(id) {
      return store.list().filter((s) => id === undefined || s.id === id).map(statusOf);
    },

    async upsert(cfg) {
      const prev = store.get(cfg.id);
      const { settings, secretsChanged } = await store.save(cfg);
      store.clearPins(settings.id);
      held.delete(settings.id);
      if (gate) {
        if (!settings.enabled) {
          await disconnect(settings.id);
        } else {
          const conn = connection(settings.id);
          const connectionChanged = !prev || !prev.enabled || secretsChanged
            || JSON.stringify([prev.transport, prev.cwd, prev.httpTransport, prev.oauth]) !== JSON.stringify([settings.transport, settings.cwd, settings.httpTransport, settings.oauth]);
          if (connectionChanged || conn.currentState === "disabled" || conn.currentState === "idle") void conn.restart();
          else syncTools(settings.id, store.cachedTools(settings.id));
        }
      }
      publishStatus(settings.id);
      return statusOf(settings);
    },

    async remove(id) {
      if (!store.get(id)) throw notFound(id);
      await disconnect(id);
      conns.delete(id);
      published.delete(id);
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
      if (!deps.agents || !deps.approvals) throw new Error("createMcpHub needs `agents` and `approvals` to serve TeamBot's tools");
      toolServer.setGate(g);
      const origin = await loopback.start();
      addLoopbackNoProxy(process.env);
      serving = { httpUrl: `${origin}/mcp`, stdioCommand: [opts.nodePath, STDIO_ENTRY] };
      return { ...serving, stdioCommand: [...serving.stdioCommand] };
    },

    async issueRunAccess(scope): Promise<McpRunAccess> {
      if (!serving) throw new ServiceError("not-serving", 409, "serveTeamBotTools() must be called before issuing run access");
      const { token, revoke } = toolServer.issue(scope);
      const env: Record<string, string> = { [TEAMBOT_MCP.env.url]: serving.httpUrl, [TEAMBOT_MCP.env.token]: token, ...noProxyEnv(process.env) };
      if (process.versions.electron && opts.nodePath === process.execPath) env.ELECTRON_RUN_AS_NODE = "1";
      const [command, ...args] = serving.stdioCommand;
      const base = { id: TEAMBOT_MCP.serverId, label: "TeamBot", enabled: true } as const;
      return {
        token,
        revoke,
        http: { ...base, transport: { kind: "http", url: serving.httpUrl, headers: { [TEAMBOT_MCP.header]: `Bearer ${token}` } }, httpTransport: "streamable", oauth: false },
        stdio: { ...base, transport: { kind: "stdio", command: command!, args, env } },
      };
    },

    async reconnect(id) {
      const s = store.get(id);
      if (!s) throw notFound(id);
      if (s.enabled && gate) await connection(id).restart();
      publishStatus(id);
      return statusById(id);
    },

    async startAuth(id) {
      const resolved = await store.resolve(id);
      if (!resolved) throw notFound(id);
      const s = resolved.settings;
      if (s.transport.kind !== "http" || s.oauth === false) throw new ServiceError("no-oauth", 400, `MCP server "${id}" does not use OAuth`);
      authorizing.add(id);
      try {
        const provider = await oauthProvider(s, true);
        authUrls.delete(id);
        const result = await auth(provider, { serverUrl: s.transport.url, ...(deps.fetch ? { fetchFn: deps.fetch } : {}) });
        if (result === "AUTHORIZED") {
          await hub.reconnect(id);
          return {};
        }
        const authorizationUrl = authUrls.get(id);
        if (s.enabled && gate && connection(id).currentState !== "connected") connection(id).needsAuth("sign-in required");
        publishStatus(id);
        return authorizationUrl ? { authorizationUrl } : {};
      } finally {
        authorizing.delete(id);
      }
    },

    async finishAuth(id, code, state) {
      if (!state) throw new ServiceError("state-required", 400, "the sign-in state is required");
      const resolved = await store.resolve(id);
      if (!resolved) throw notFound(id);
      if (resolved.settings.transport.kind !== "http" || resolved.settings.oauth === false) throw new ServiceError("no-oauth", 400, `MCP server "${id}" does not use OAuth`);
      const expected = (await secrets.get(id))["oauth.state"];
      if (!expected || expected !== state) throw new ServiceError("state-mismatch", 400, "sign-in state does not match");
      const provider = await oauthProvider(resolved.settings, true);
      const result = await auth(provider, { serverUrl: resolved.settings.transport.url, authorizationCode: code, ...(deps.fetch ? { fetchFn: deps.fetch } : {}) });
      if (result !== "AUTHORIZED") throw new ServiceError("sign-in-incomplete", 400, "sign-in was not completed");
      stateToServer.delete(state);
      authUrls.delete(id);
      return hub.reconnect(id);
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
        try {
          await store.save({ ...c.settings, enabled: false });
          imported.push(c.settings.id);
        } catch (err) {
          skipped.push({ ...c, status: "invalid", reason: err instanceof Error ? err.message : String(err) });
        }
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

/** NO_PROXY (and no_proxy off Windows, where names are case-sensitive) with the loopback names added. */
export function noProxyEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const current = env.NO_PROXY ?? env.no_proxy ?? "";
  const entries = current.split(",").map((e) => e.trim()).filter(Boolean);
  for (const host of LOOPBACK_NO_PROXY) if (!entries.includes(host)) entries.push(host);
  const value = entries.join(",");
  return process.platform === "win32" ? { NO_PROXY: value } : { NO_PROXY: value, no_proxy: value };
}

/**
 * Agent CLIs inherit the engine's environment (drivers start them from it). With an HTTP(S)_PROXY set, a CLI could
 * send its calls to TeamBot's loopback endpoint through that proxy; loopback in NO_PROXY keeps them local.
 */
function addLoopbackNoProxy(env: NodeJS.ProcessEnv): void {
  Object.assign(env, noProxyEnv(env));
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
