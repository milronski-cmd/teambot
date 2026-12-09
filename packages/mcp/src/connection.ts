// Adapted from OpenMausBot server/drivers/chat-direct-mcp.ts (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError, ToolListChangedNotificationSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Clock, McpServerStatus } from "@teambot/contracts";
import type { ResolvedServer } from "./config-store.ts";
import { maskSecrets } from "./secrets.ts";
import type { McpServerState } from "./types.ts";

export interface ConnectionOptions {
  startupTimeoutMs: number;
  callTimeoutMs: number;
  backoff: { initialMs: number; maxMs: number };
  now: Clock;
}

export interface TransportChoice {
  make: () => Transport;
  /** Whether a failure of this transport may fall back to the next one (Streamable HTTP -> SSE). */
  fallbackOn?: (err: unknown) => boolean;
}

export interface ConnectionHost {
  resolve(): Promise<ResolvedServer | undefined>;
  transports(server: ResolvedServer): TransportChoice[] | Promise<TransportChoice[]>;
  onTools(tools: Tool[]): void;
  onState(prev: McpServerState, next: McpServerState, conn: McpConnection): void;
  /** Bounds how many servers start at the same time. */
  limit<T>(fn: () => Promise<T>): Promise<T>;
}

const MAX_TOOL_PAGES = 100;
const MAX_TOOLS = 2_000;
const STDERR_LINES = 20;
const CLIENT_INFO = { name: "teambot", version: "5.0.0" };

export class ServerUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ServerUnavailableError";
  }
}

/**
 * One MCP server: connects, lists tools, calls them, and reconnects with exponential backoff. A failure here never
 * throws out of start(): the server goes to "failed" (retried later) or "needs-auth" (waits for the user).
 */
export class McpConnection {
  readonly id: string;
  private host: ConnectionHost;
  private opts: ConnectionOptions;
  private client: Client | undefined;
  private state: McpServerState = "idle";
  private generation = 0;
  private pending: Promise<void> | undefined;
  private retryTimer: NodeJS.Timeout | undefined;
  private stderrLines: string[] = [];
  private secretValues: string[] = [];
  private attempts = 0;
  private error: string | undefined;
  private connectedAt: string | undefined;
  private nextRetryAt: string | undefined;
  private unresolved: string[] = [];

  constructor(id: string, host: ConnectionHost, opts: ConnectionOptions) {
    this.id = id;
    this.host = host;
    this.opts = opts;
  }

  get currentState(): McpServerState {
    return this.state;
  }

  status(): Pick<McpServerStatus, "state" | "error" | "attempts" | "nextRetryAt" | "connectedAt" | "stderr"> {
    const out: ReturnType<McpConnection["status"]> = { state: this.state, attempts: this.attempts };
    if (this.error) out.error = maskSecrets(this.unresolved.length ? `${this.error} (not expanded: ${this.unresolved.join(", ")}; only system variables and this server's vault references are expanded)` : this.error, this.secretValues);
    if (this.nextRetryAt) out.nextRetryAt = this.nextRetryAt;
    if (this.connectedAt) out.connectedAt = this.connectedAt;
    if (this.stderrLines.length) out.stderr = maskSecrets(this.stderrLines.join("\n"), this.secretValues);
    return out;
  }

  /** Starts a connection attempt unless one is running or the server is connected; resolves when it settles. */
  start(): Promise<void> {
    if (this.state === "connected" && this.client) return Promise.resolve();
    if (this.pending) return this.pending;
    this.clearRetry();
    const run = this.attempt().finally(() => {
      if (this.pending === run) this.pending = undefined;
    });
    this.pending = run;
    return run;
  }

  /** Drops the current connection (if any) and connects again now. */
  async restart(): Promise<void> {
    await this.halt("idle");
    this.attempts = 0;
    await this.start();
  }

  /** Stops for good (disabled or removed): closes the client and cancels retries. */
  stop(): Promise<void> {
    return this.halt("disabled");
  }

  /** Marks that the server waits for an OAuth sign-in; no automatic retries until restart(). */
  needsAuth(message: string): void {
    this.clearRetry();
    this.error = message;
    this.setState("needs-auth");
  }

  async callTool(name: string, args: Record<string, unknown>, opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<CallToolResult | { toolResult: unknown }> {
    const timeout = opts.timeoutMs ?? this.opts.callTimeoutMs;
    const client = await this.ready(Math.min(timeout, this.opts.startupTimeoutMs), opts.signal);
    try {
      return await client.callTool({ name, arguments: args }, undefined, {
        timeout,
        resetTimeoutOnProgress: true,
        maxTotalTimeout: timeout * 4,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        this.dropClient(client);
        this.needsAuth("sign-in required");
      } else if (isBrokenConnection(err) && !opts.signal?.aborted) {
        this.broken(client, err);
      }
      throw err;
    }
  }

  private async ready(waitMs: number, signal?: AbortSignal): Promise<Client> {
    if (this.state === "connected" && this.client) return this.client;
    if (this.pending) {
      await raceTimeout(this.pending, waitMs, signal).catch((err: unknown) => {
        if (signal?.aborted) throw err;
      });
      if (this.state === "connected" && this.client) return this.client;
    }
    const why = this.state === "needs-auth" ? "waits for sign-in" : this.state === "disabled" ? "is switched off" : `is unavailable${this.error ? ` (${this.error})` : ""}`;
    throw new ServerUnavailableError(maskSecrets(`MCP server "${this.id}" ${why}${this.nextRetryAt ? `; next retry ${this.nextRetryAt}` : ""}`, this.secretValues));
  }

  private async attempt(): Promise<void> {
    const gen = ++this.generation;
    this.nextRetryAt = undefined;
    this.setState("connecting");
    try {
      await this.host.limit(() => this.connectOnce(gen));
    } catch (err) {
      if (gen !== this.generation) return;
      if (err instanceof UnauthorizedError) {
        this.needsAuth("sign-in required");
        return;
      }
      this.attempts++;
      this.error = describe(err);
      this.setState("failed");
      this.scheduleRetry();
    }
  }

  private async connectOnce(gen: number): Promise<void> {
    if (gen !== this.generation) return;
    const resolved = await this.host.resolve();
    if (!resolved) throw new Error("server definition not found");
    this.secretValues = resolved.secretValues;
    this.unresolved = resolved.unresolved;
    const choices = await this.host.transports(resolved);
    let firstError: unknown;
    for (const choice of choices) {
      if (gen !== this.generation) return;
      const client = new Client(CLIENT_INFO, { capabilities: {} });
      const transport = choice.make();
      this.captureStderr(transport);
      try {
        const handshake = async () => {
          await client.connect(transport, { timeout: this.opts.startupTimeoutMs });
          return listAllTools(client, this.opts.startupTimeoutMs);
        };
        const tools = await raceTimeout(handshake(), this.opts.startupTimeoutMs + 1_000);
        if (gen !== this.generation) {
          await client.close().catch(() => {});
          return;
        }
        this.adopt(client, gen);
        this.host.onTools(tools);
        return;
      } catch (err) {
        await client.close().catch(() => {});
        if (err instanceof UnauthorizedError) throw err;
        firstError ??= err;
        if (!choice.fallbackOn?.(err)) break;
      }
    }
    throw firstError ?? new Error("no transport");
  }

  private adopt(client: Client, gen: number): void {
    if (this.client && this.client !== client) this.dropClient(this.client);
    this.client = client;
    this.attempts = 0;
    this.error = undefined;
    this.connectedAt = this.opts.now().toISOString();
    client.onclose = () => {
      if (gen !== this.generation || this.client !== client) return;
      this.broken(client, new Error("connection closed"));
    };
    client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
      if (gen !== this.generation) return;
      try {
        const tools = await listAllTools(client, this.opts.startupTimeoutMs);
        if (gen === this.generation) this.host.onTools(tools);
      } catch {
        // Keeps the previous tool list; the next reconnect lists again.
      }
    });
    this.setState("connected");
  }

  private broken(client: Client, err: unknown): void {
    if (this.client !== client) return;
    this.dropClient(client);
    this.generation++;
    this.attempts = Math.max(1, this.attempts + 1);
    this.error = describe(err);
    this.setState("failed");
    this.scheduleRetry();
  }

  private dropClient(client: Client): void {
    if (this.client === client) this.client = undefined;
    client.onclose = undefined;
    void client.close().catch(() => {});
  }

  private async halt(state: McpServerState): Promise<void> {
    this.generation++;
    this.clearRetry();
    this.pending = undefined;
    const client = this.client;
    this.client = undefined;
    if (client) {
      client.onclose = undefined;
      await client.close().catch(() => {});
    }
    this.setState(state);
  }

  private scheduleRetry(): void {
    this.clearRetry();
    const base = Math.min(this.opts.backoff.maxMs, this.opts.backoff.initialMs * 2 ** Math.max(0, this.attempts - 1));
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    this.nextRetryAt = new Date(this.opts.now().getTime() + delay).toISOString();
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.start();
    }, delay);
    this.retryTimer.unref?.();
  }

  private clearRetry(): void {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.nextRetryAt = undefined;
  }

  private setState(next: McpServerState): void {
    const prev = this.state;
    this.state = next;
    if (prev !== next) this.host.onState(prev, next, this);
  }

  private captureStderr(transport: Transport): void {
    const stream = (transport as { stderr?: NodeJS.ReadableStream | null }).stderr;
    if (!stream || typeof stream.on !== "function") return;
    stream.on("data", (chunk: Buffer | string) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.stderrLines.push(line.length > 500 ? `${line.slice(0, 500)}…` : line);
      }
      if (this.stderrLines.length > STDERR_LINES) this.stderrLines.splice(0, this.stderrLines.length - STDERR_LINES);
    });
  }
}

export async function listAllTools(client: Client, timeoutMs: number): Promise<Tool[]> {
  if (!client.getServerCapabilities()?.tools) return [];
  const tools: Tool[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page++) {
    const res = await client.listTools(cursor ? { cursor } : {}, { timeout: timeoutMs });
    tools.push(...res.tools);
    if (tools.length > MAX_TOOLS) throw new Error(`server offers more than ${MAX_TOOLS} tools`);
    if (!res.nextCursor) return tools;
    if (cursors.has(res.nextCursor)) throw new Error("tools/list returned a repeating cursor");
    cursors.add(res.nextCursor);
    cursor = res.nextCursor;
  }
  throw new Error("tools/list exceeded the page limit");
}

/** Transport failures (process gone, connection refused, session lost) — not errors a tool reported. */
function isBrokenConnection(err: unknown): boolean {
  if (err instanceof McpError) return err.code === ErrorCode.ConnectionClosed;
  if (err instanceof StreamableHTTPError) return err.code === 404 || err.code === -1 || (err.code !== undefined && err.code >= 500);
  return err instanceof TypeError || (err instanceof Error && /ECONNREFUSED|ECONNRESET|EPIPE|socket hang up|fetch failed|Not connected/i.test(err.message));
}

function describe(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const code = (err as { code?: unknown }).code;
  const text = typeof code === "string" && !msg.includes(code) ? `${code}: ${msg}` : msg;
  return text.length > 500 ? `${text.slice(0, 500)}…` : text;
}

function raceTimeout<T>(p: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    timer.unref?.();
    const onAbort = () => reject(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
    signal?.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    });
  });
}
