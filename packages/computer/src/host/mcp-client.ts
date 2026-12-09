import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { secretlessEnv } from "../util/env.ts";

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpToolResult {
  content?: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string } | { type: string; [k: string]: unknown })[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

/** Minimal MCP client over line-delimited JSON-RPC 2.0 on a child's stdio (what `cua-driver mcp` speaks). */
export class StdioMcpClient {
  private child: ChildProcess | undefined;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  private exited: Error | undefined;
  readonly name: string;

  constructor(name = "mcp") {
    this.name = name;
  }

  async start(command: string, args: string[], env: Record<string, string>, timeoutMs = 20_000): Promise<void> {
    const child = spawn(command, args, {
      env: secretlessEnv(env),
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stderr?.resume();
    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (line) => this.onLine(line));
    const fail = (err: Error) => {
      this.exited = err;
      for (const [, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.pending.clear();
    };
    child.on("error", (err) => fail(new Error(`${this.name} could not start: ${err.message}`)));
    child.on("exit", (code) => fail(new Error(`${this.name} exited (code ${code ?? "none"})`)));
    await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "teambot", version: "5" },
    }, timeoutMs);
    this.notify("notifications/initialized", {});
  }

  private onLine(line: string): void {
    const text = line.trim();
    if (!text.startsWith("{")) return;
    let msg: { id?: number; result?: unknown; error?: { message?: string } };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof msg.id !== "number") return;
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(msg.error.message ?? "MCP error"));
    else p.resolve(msg.result);
  }

  private write(obj: unknown): void {
    if (this.exited) throw this.exited;
    if (!this.child?.stdin?.writable) throw new Error(`${this.name} is not running`);
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  notify(method: string, params: unknown): void {
    this.write({ jsonrpc: "2.0", method, params });
  }

  request<T = unknown>(method: string, params: unknown, timeoutMs = 60_000, signal?: AbortSignal): Promise<T> {
    if (this.exited) return Promise.reject(this.exited);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name}: ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve: (v) => resolve(v as T), reject, timer });
      signal?.addEventListener("abort", () => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        reject(new Error(`${this.name}: ${method} cancelled`));
      }, { once: true });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err as Error);
      }
    });
  }

  async listTools(): Promise<McpTool[]> {
    const r = await this.request<{ tools?: McpTool[] }>("tools/list", {});
    return r.tools ?? [];
  }

  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal, timeoutMs = 60_000): Promise<McpToolResult> {
    return this.request<McpToolResult>("tools/call", { name, arguments: args }, timeoutMs, signal);
  }

  get alive(): boolean {
    return this.child !== undefined && this.exited === undefined;
  }

  close(): void {
    const c = this.child;
    this.child = undefined;
    if (!c) return;
    try {
      c.stdin?.end();
      c.kill();
    } catch {}
  }
}
