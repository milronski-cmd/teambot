import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type RouteHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>;

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * One HTTP listener on loopback for this package: the TeamBot MCP endpoint and the OAuth callback. Requests whose
 * Host header is not a loopback name are refused (DNS rebinding: a web page must not reach it by another name).
 */
export class Loopback {
  private host: string;
  private port: number;
  private server: Server | undefined;
  private starting: Promise<string> | undefined;
  private routes = new Map<string, RouteHandler>();
  private boundPort = 0;

  constructor(host = "127.0.0.1", port = 0) {
    this.host = host;
    this.port = port;
  }

  route(path: string, handler: RouteHandler): void {
    this.routes.set(path, handler);
  }

  get origin(): string | undefined {
    if (!this.server || !this.boundPort) return undefined;
    return `http://${this.host.includes(":") ? `[${this.host}]` : this.host}:${this.boundPort}`;
  }

  start(): Promise<string> {
    if (this.starting) return this.starting;
    this.starting = new Promise<string>((resolve, reject) => {
      const server = createServer((req, res) => void this.dispatch(req, res));
      server.on("error", (err) => {
        this.starting = undefined;
        reject(err);
      });
      server.listen(this.port, this.host, () => {
        this.boundPort = (server.address() as AddressInfo).port;
        this.server = server;
        server.unref();
        resolve(this.origin!);
      });
    });
    return this.starting;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.starting = undefined;
    this.boundPort = 0;
    if (!server) return;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const hostHeader = req.headers.host ?? "";
      const hostname = hostHeader.replace(/:\d+$/, "").toLowerCase();
      if (!LOOPBACK_HOSTS.has(hostname)) return send(res, 403, "forbidden host");
      const origin = req.headers.origin;
      if (origin && origin !== "null") {
        let originHost = "";
        try {
          originHost = new URL(origin).hostname;
        } catch {
          // An unparseable Origin is treated as foreign.
        }
        if (!LOOPBACK_HOSTS.has(originHost) && !LOOPBACK_HOSTS.has(`[${originHost}]`)) return send(res, 403, "forbidden origin");
      }
      const url = new URL(req.url ?? "/", `http://${hostHeader || "127.0.0.1"}`);
      const handler = this.routes.get(url.pathname);
      if (!handler) return send(res, 404, "not found");
      await handler(req, res, url);
    } catch {
      if (!res.headersSent) send(res, 500, "internal error");
      else res.end();
    }
  }
}

export function send(res: ServerResponse, status: number, body: string, type = "text/plain; charset=utf-8", headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...headers });
  res.end(body);
}

export async function readBody(req: IncomingMessage, max: number): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    size += buf.length;
    if (size > max) throw new BodyTooLarge();
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export class BodyTooLarge extends Error {}
