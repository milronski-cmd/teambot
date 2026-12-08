import { createWriteStream, existsSync, mkdirSync, renameSync, statSync, type WriteStream } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { format } from "node:util";
import { serve } from "@hono/node-server";
import { Db } from "@teambot/store";
import { createApp } from "./app.ts";
import { createSessionToken } from "./auth.ts";
import { createDevFakes } from "./dev-fakes.ts";
import { acquireLock, type LockInfo } from "./lock.ts";
import { defaultDirs } from "./paths.ts";
import type { AvailableServices, ServiceName } from "./services.ts";
import { wireServices } from "./wire.ts";

export const DEFAULT_PORT = 18420;

export interface EngineDeps {
  home: string;
  port?: number;
  hostname?: string;
  /** Demo mode: in-memory fakes with demo data instead of the real services. */
  fake?: boolean;
  version?: string;
  webDistDir?: string;
  templatesDir?: string;
  /** Pre-built services (tests, integration). Skips wiring. */
  services?: AvailableServices;
  log?: (line: string) => void;
  /** Called when a local client asks the engine to shut down (POST /api/v1/system/shutdown). */
  onShutdownRequest?: () => void;
}

export interface RunningEngine {
  url: string;
  port: number;
  pending: ServiceName[];
  stop(): Promise<void>;
}

export type StartResult = { ok: true; engine: RunningEngine } | { ok: false; reason: "already-running"; holder: LockInfo } | { ok: false; reason: "port-in-use"; port: number };

/**
 * Starts the engine: single-instance lock, fresh session token, services, HTTP server. stop() is
 * graceful: open event streams end, the server stops accepting, background services stop, the lock goes.
 */
export async function startEngine(deps: EngineDeps): Promise<StartResult> {
  const log = deps.log ?? ((l: string) => console.log(l));
  mkdirSync(deps.home, { recursive: true });
  const locked = await acquireLock({ path: join(deps.home, "engine.lock") });
  if (!locked.ok) return { ok: false, reason: "already-running", holder: locked.holder };
  const lock = locked.lock;

  let db: Db | undefined;
  let closeFakes: (() => void) | undefined;
  let services: AvailableServices;
  let pending: ServiceName[] = [];
  try {
    if (deps.services) {
      services = deps.services;
    } else if (deps.fake) {
      const fakes = createDevFakes();
      services = fakes.services;
      closeFakes = fakes.close;
    } else {
      db = new Db(join(deps.home, "teambot.db"));
      const wired = wireServices({ db, templatesDir: deps.templatesDir ?? defaultDirs.templates });
      services = wired.services;
      pending = wired.pending;
    }
  } catch (err) {
    lock.release();
    throw err;
  }

  const { token } = createSessionToken({ home: deps.home });
  const shutdown = new AbortController();
  const app = createApp({
    services,
    sessionToken: token,
    version: deps.version ?? "5.0.0-alpha.0",
    startedAt: Date.now(),
    webDistDir: deps.webDistDir ?? defaultDirs.webDist,
    shutdownSignal: shutdown.signal,
    responseValidation: deps.fake ? "warn" : "off",
    ...(deps.onShutdownRequest ? { onShutdownRequest: deps.onShutdownRequest } : {}),
  });

  const hostname = deps.hostname ?? "127.0.0.1";
  const port = deps.port ?? DEFAULT_PORT;
  let server: ReturnType<typeof serve>;
  try {
    server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
      const s = serve({ fetch: app.fetch, port, hostname }, () => resolve(s));
      s.once("error", reject);
    });
  } catch (err) {
    closeFakes?.();
    db?.close();
    lock.release();
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") return { ok: false, reason: "port-in-use", port };
    throw err;
  }
  const actualPort = (server.address() as AddressInfo).port;
  lock.update({ port: actualPort });
  services.scheduler?.start();
  const url = `http://${hostname.includes(":") ? `[${hostname}]` : hostname}:${actualPort}`;

  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= (async () => {
      shutdown.abort();
      const http = server as { closeAllConnections?: () => void; closeIdleConnections?: () => void };
      await new Promise<void>((resolve) => {
        // Ended event streams leave keep-alive sockets behind; close them as they go idle, and cut the rest after 5 s.
        const idle = setInterval(() => http.closeIdleConnections?.(), 50);
        const force = setTimeout(() => {
          http.closeAllConnections?.();
          resolve();
        }, 5_000);
        force.unref();
        server.close(() => {
          clearInterval(idle);
          clearTimeout(force);
          resolve();
        });
        http.closeIdleConnections?.();
      });
      for (const [name, fn] of [["scheduler", () => services.scheduler?.stop()], ["gateway", () => services.gateway?.stop()]] as const) {
        try {
          await fn();
        } catch (err) {
          log(`[engine] ${name} stop failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      closeFakes?.();
      db?.close();
      lock.release();
    })());

  return { ok: true, engine: { url, port: actualPort, pending, stop } };
}

/** Appends console output to TEAMBOT_HOME/logs/engine.log (rotated once at 5 MB) when running hidden. */
export function attachFileLog(dir: string, maxBytes = 5 * 1024 * 1024): WriteStream {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "engine.log");
  if (existsSync(path) && statSync(path).size > maxBytes) renameSync(path, `${path}.1`);
  const stream = createWriteStream(path, { flags: "a" });
  const write = (level: string) => (...args: unknown[]) => stream.write(`${new Date().toISOString()} ${level} ${format(...args)}\n`);
  console.log = write("info");
  console.info = write("info");
  console.warn = write("warn");
  console.error = write("error");
  return stream;
}
