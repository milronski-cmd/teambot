import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import { serve } from "@hono/node-server";
import { DEFAULT_ENGINE_PORT, ENV, systemClock, type Clock, type EngineStartOptions, type EngineStartResult, type StartEngine } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { createApp } from "./app.ts";
import { createSessionToken } from "./auth.ts";
import { createDevFakes } from "./dev-fakes.ts";
import { acquireLock } from "./lock.ts";
import { createNetworkAccess, listenOn, type NetworkAccess, type PhoneAddress } from "./network.ts";
import { defaultDirs, homePaths } from "./paths.ts";
import type { AvailableServices, Services } from "./services.ts";
import { loadPackageFactories, wireServices, type PackageFactories, type WireOptions } from "./wire.ts";

/** What startEngine resolves from options, ENV and defaults (exported for the CLI and tests). */
export interface ResolvedEngineOptions {
  home: string;
  host: string;
  port: number;
  resourcesDir: string;
  webDistDir: string;
}

export function resolveEngineOptions(opts: Omit<EngineStartOptions, "launchedBy">, env: Record<string, string | undefined> = process.env): ResolvedEngineOptions {
  const envPort = env[ENV.port] !== undefined && env[ENV.port] !== "" ? Number(env[ENV.port]) : undefined;
  return {
    home: opts.home ?? env[ENV.home] ?? join(homedir(), ".teambot"),
    host: opts.host ?? "127.0.0.1",
    port: opts.port ?? (envPort !== undefined && Number.isInteger(envPort) ? envPort : DEFAULT_ENGINE_PORT),
    resourcesDir: opts.resourcesDir ?? env[ENV.resourcesDir] ?? defaultDirs.resources,
    webDistDir: opts.webDistDir ?? env[ENV.webDist] ?? defaultDirs.webDist,
  };
}

/** Test and integration hooks beyond the contract options. */
export interface EngineExtras {
  env?: Record<string, string | undefined>;
  /** Pre-built services: skips wiring (tests). */
  services?: AvailableServices;
  /** Package factories instead of wiring/packages.ts (tests with fakes). */
  factories?: PackageFactories;
  /** Extra wiring options (scripted models, no wake timer, no drivers). */
  wire?: Partial<Omit<WireOptions, "db" | "home" | "resourcesDir" | "factories">>;
  /** Called with the wired services before they start (end-to-end tests register fixture tools here). */
  onWired?: (services: Services) => void | Promise<void>;
  now?: Clock;
  /** Origins allowed besides the engine's own (Vite dev server). */
  extraOrigins?: string[];
  log?: (line: string) => void;
  /** Called after POST /system/shutdown stopped the engine (the CLI exits then). */
  onStopped?: () => void;
  /** This PC's addresses for phones (default: from the network interfaces); tests use loopback aliases. */
  networkAddresses?: () => PhoneAddress[];
}

const DEV_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];
const NETWORK_SYNC_MS = 30_000;

/** The contract entry point (system.ts StartEngine). */
export const startEngine: StartEngine = (opts) => startEngineWith(opts);

/**
 * Starts the engine: single-instance lock, services (real wiring, demo fakes or given ones), session token,
 * HTTP on loopback. stop() (or aborting opts.signal) shuts down in the documented reverse order.
 */
export async function startEngineWith(opts: EngineStartOptions, extra: EngineExtras = {}): Promise<EngineStartResult> {
  const env = extra.env ?? process.env;
  const log = extra.log ?? ((l: string) => console.log(l));
  const now = extra.now ?? systemClock;
  const o = resolveEngineOptions(opts, env);
  if (opts.signal?.aborted) throw new Error("startEngine: signal already aborted");
  mkdirSync(o.home, { recursive: true });
  const locked = await acquireLock({ path: join(o.home, "engine.lock") });
  if (!locked.ok) return { ok: false, reason: "already-running", ...(locked.holder.port !== undefined ? { port: locked.holder.port } : {}) };
  const lock = locked.lock;
  // Listening comes last (after the scheduler started), so check the port before starting anything.
  if (o.port !== 0 && !(await portFree(o.host, o.port))) {
    lock.release();
    return { ok: false, reason: "port-in-use", port: o.port };
  }

  let db: Db | undefined;
  const closers: (() => unknown)[] = [];
  let services: AvailableServices;
  const net: { access?: NetworkAccess } = {};
  const cleanup = async () => {
    for (const c of closers.splice(0).reverse()) {
      try {
        await c();
      } catch (err) {
        log(`[engine] cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    db?.close();
    lock.release();
  };

  try {
    if (extra.services) {
      services = extra.services;
    } else if (opts.fake) {
      const fakes = createDevFakes({ now, pairingHosts: () => net.access?.urls() ?? [] });
      services = fakes.services;
      closers.push(fakes.close);
    } else {
      db = new Db(homePaths(o.home).db);
      const factories = extra.factories ?? (await loadPackageFactories());
      const wiring = wireServices({ ...extra.wire, db, home: o.home, resourcesDir: o.resourcesDir, factories, now, log, baseUrl: () => net.access?.urls() ?? [] });
      services = wiring.services;
      closers.push(() => wiring.stop());
      await extra.onWired?.(wiring.services);
      await wiring.start();
    }
  } catch (err) {
    await cleanup();
    throw err;
  }

  const shutdown = new AbortController();
  let stop: () => Promise<void> = async () => {};
  let app: ReturnType<typeof createApp>;
  let token: string;
  const listening = { port: 0 };
  const networkEnabled = () => services.settings?.get().network.enabled === true;
  const network = createNetworkAccess({
    enabled: networkEnabled,
    port: () => listening.port,
    listen: (host, port) => listenOn((req, env) => app.fetch(req, env), host, port),
    mainHost: o.host,
    log,
    ...(extra.networkAddresses ? { addresses: extra.networkAddresses } : {}),
  });
  net.access = network;
  try {
    token = createSessionToken({ home: o.home }).token;
    app = createApp({
      networkAccess: networkEnabled,
      network,
      services,
      sessionToken: token,
      version: opts.version ?? "5.0.0-alpha.0",
      now,
      home: o.home,
      resourcesDir: o.resourcesDir,
      webDistDir: o.webDistDir,
      shutdownSignal: shutdown.signal,
      extraOrigins: extra.extraOrigins ?? (opts.launchedBy === "dev" ? DEV_ORIGINS : []),
      responseValidation: opts.fake || opts.launchedBy === "dev" ? "warn" : "off",
      onShutdownRequest: () => {
        void stop().then(() => extra.onStopped?.());
      },
    });
  } catch (err) {
    await cleanup();
    throw err;
  }

  let server: ReturnType<typeof serve>;
  try {
    server = await new Promise<ReturnType<typeof serve>>((resolve, reject) => {
      const s = serve({ fetch: app.fetch, port: o.port, hostname: o.host }, () => resolve(s));
      s.once("error", reject);
    });
  } catch (err) {
    await cleanup();
    if ((err as NodeJS.ErrnoException).code === "EADDRINUSE") return { ok: false, reason: "port-in-use", port: o.port };
    throw err;
  }
  const connections = trackConnections(server);
  const port = (server.address() as AddressInfo).port;
  lock.update({ port });
  const url = `http://${o.host.includes(":") ? `[${o.host}]` : o.host}:${port}`;
  log(`[engine] listening on ${url} (launched by ${opts.launchedBy}${opts.fake ? ", demo data" : ""})`);
  listening.port = port;
  await network.sync();
  // Addresses change (DHCP, another Wi-Fi, Tailscale starting after logon): follow them while network access is on.
  const followAddresses = setInterval(() => void network.sync(), NETWORK_SYNC_MS);
  followAddresses.unref();

  let stopping: Promise<void> | undefined;
  stop = () =>
    (stopping ??= (async () => {
      // 1. HTTP and open streams first, so nothing new arrives while the services stop.
      shutdown.abort();
      clearInterval(followAddresses);
      await network.close();
      await closeHttp(server, connections);
      // 2-6. services in reverse start order, then the db and the lock.
      await cleanup();
      log("[engine] stopped");
    })());
  opts.signal?.addEventListener("abort", () => void stop(), { once: true });

  return { ok: true, engine: { url, port, stop } };
}

function portFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen({ host, port, exclusive: true }, () => probe.close(() => resolve(true)));
  });
}

/**
 * Connections with no request in flight. Node 24 (the Electron the desktop app runs the engine in) leaves connections
 * that never sent a request out of closeIdleConnections(), and a client's connection pool may open one at shutdown.
 */
function trackConnections(server: ReturnType<typeof serve>): { idle(): Socket[] } {
  const open = new Set<Socket>();
  const busy = new Set<Socket>();
  server.on("connection", (socket: Socket) => {
    open.add(socket);
    socket.once("close", () => {
      open.delete(socket);
      busy.delete(socket);
    });
  });
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    busy.add(req.socket);
    res.once("close", () => busy.delete(req.socket));
  });
  return { idle: () => [...open].filter((s) => !busy.has(s)) };
}

async function closeHttp(server: ReturnType<typeof serve>, connections: { idle(): Socket[] }): Promise<void> {
  const http = server as { closeAllConnections?: () => void; closeIdleConnections?: () => void };
  const closeIdle = () => {
    http.closeIdleConnections?.();
    for (const socket of connections.idle()) socket.destroy();
  };
  await new Promise<void>((resolve) => {
    // Ended event streams leave keep-alive sockets behind; close them as they go idle, and cut the rest after 5 s.
    const idle = setInterval(closeIdle, 50);
    const force = setTimeout(() => {
      clearInterval(idle);
      http.closeAllConnections?.();
      resolve();
    }, 5_000);
    force.unref();
    server.close(() => {
      clearInterval(idle);
      clearTimeout(force);
      resolve();
    });
    closeIdle();
  });
}

/**
 * Appends console output to TEAMBOT_HOME/logs/engine.log when running hidden. The engine runs for weeks
 * between logons, so the file is rotated to engine.log.1 whenever it passes maxBytes, not only at start.
 */
export function attachFileLog(dir: string, maxBytes = 5 * 1024 * 1024, now: Clock = systemClock): { path: string } {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "engine.log");
  let size = existsSync(path) ? statSync(path).size : 0;
  const write = (level: string) => (...args: unknown[]) => {
    const line = `${now().toISOString()} ${level} ${format(...args)}\n`;
    try {
      if (size > 0 && size + Buffer.byteLength(line) > maxBytes) {
        renameSync(path, `${path}.1`);
        size = 0;
      }
      appendFileSync(path, line);
      size += Buffer.byteLength(line);
    } catch {
      // Logging must never take the engine down (disk full, file locked by a viewer).
    }
  };
  console.log = write("info");
  console.info = write("info");
  console.warn = write("warn");
  console.error = write("error");
  return { path };
}
