import type { Readable } from "node:stream";

/** Calls onLine for each newline-delimited JSON object on the stream; non-JSON lines go to onOther. */
export function readJsonLines(stream: Readable, onLine: (msg: Record<string, unknown>) => void, onOther?: (line: string) => void): void {
  let buffer = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, "").trim();
      buffer = buffer.slice(nl + 1);
      if (line) parseLine(line, onLine, onOther);
      nl = buffer.indexOf("\n");
    }
  });
  stream.on("end", () => {
    const line = buffer.trim();
    buffer = "";
    if (line) parseLine(line, onLine, onOther);
  });
}

function parseLine(line: string, onLine: (msg: Record<string, unknown>) => void, onOther?: (line: string) => void): void {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    onOther?.(line);
    return;
  }
  if (msg && typeof msg === "object" && !Array.isArray(msg)) onLine(msg as Record<string, unknown>);
  else onOther?.(line);
}

export class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "RpcError";
    this.code = code;
    this.data = data;
  }
}

interface Pending {
  method: string;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export interface RpcHandlers {
  /** A request from the other side. Return the result, or throw RpcError. Unanswered requests block CLIs, so every one is answered. */
  request(method: string, params: Record<string, unknown>, id: string | number): Promise<unknown> | unknown;
  notification(method: string, params: Record<string, unknown>): void;
}

/** JSON-RPC 2.0 over newline-delimited JSON (Codex app-server and ACP both speak this on stdio). */
export class JsonRpcPeer {
  private nextId = 1;
  private pending = new Map<string | number, Pending>();
  private write: (line: string) => void;
  private handlers: RpcHandlers;
  private closed: Error | undefined;

  constructor(write: (line: string) => void, handlers: RpcHandlers) {
    this.write = write;
    this.handlers = handlers;
  }

  request<T = any>(method: string, params: unknown, timeoutMs?: number): Promise<T> {
    if (this.closed) return Promise.reject(this.closed);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id);
            reject(new Error(`${method} timed out after ${timeoutMs} ms`));
          }, timeoutMs)
        : undefined;
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (!this.closed) this.send({ jsonrpc: "2.0", method, params });
  }

  handle(msg: Record<string, unknown>): void {
    const id = msg.id as string | number | undefined;
    const method = typeof msg.method === "string" ? msg.method : undefined;
    if (id !== undefined && id !== null && !method) {
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (p.timer) clearTimeout(p.timer);
      const err = msg.error as { code?: number; message?: string; data?: unknown } | undefined;
      if (err) p.reject(new RpcError(typeof err.code === "number" ? err.code : -32000, String(err.message ?? "error"), err.data));
      else p.resolve(msg.result);
      return;
    }
    if (!method) return;
    const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
    if (id === undefined || id === null) {
      this.handlers.notification(method, params);
      return;
    }
    Promise.resolve()
      .then(() => this.handlers.request(method, params, id))
      .then(
        (result) => this.send({ jsonrpc: "2.0", id, result: result ?? null }),
        (err: unknown) => {
          const e = err instanceof RpcError ? err : new RpcError(-32603, err instanceof Error ? err.message : String(err));
          this.send({ jsonrpc: "2.0", id, error: { code: e.code, message: e.message } });
        },
      );
  }

  /** Rejects everything still waiting (the process exited). */
  close(error: Error): void {
    this.closed = error;
    for (const [id, p] of this.pending) {
      if (p.timer) clearTimeout(p.timer);
      p.reject(error);
      this.pending.delete(id);
    }
  }

  private send(obj: unknown): void {
    if (this.closed) return;
    try {
      this.write(JSON.stringify(obj) + "\n");
    } catch (err) {
      this.close(err instanceof Error ? err : new Error(String(err)));
    }
  }
}
