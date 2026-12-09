import { ENV, type EngineHandle, type EngineStartOptions, type EngineStartResult, type StartEngine } from "@teambot/contracts";
import { DESKTOP_ENV } from "../config.ts";
import { errorText } from "../log.ts";

/** Shell -> engine host channel (utilityProcess env), next to the contract ENV the engine itself honours. */
export const HOST_ENV = {
  engineModule: DESKTOP_ENV.engineModule,
  host: "TEAMBOT_HOST",
  version: "TEAMBOT_VERSION",
} as const;

export const DEFAULT_ENGINE_MODULE = "@teambot/server";

export type EngineRefusal = Extract<EngineStartResult, { ok: false }>["reason"];

export type HostToShell =
  | { type: "engine.started"; url: string; port: number }
  | { type: "engine.failed"; error: string; reason?: EngineRefusal; port?: number };

export type ShellToHost = { type: "engine.stop" };

export function isHostMessage(m: unknown): m is HostToShell {
  return typeof m === "object" && m !== null && ["engine.started", "engine.failed"].includes((m as { type?: unknown }).type as string);
}

/** The server module's `startEngine` (contracts StartEngine), or undefined when it exports none. */
export function startFunction(mod: Record<string, unknown>): StartEngine | undefined {
  return typeof mod["startEngine"] === "function" ? (mod["startEngine"] as StartEngine) : undefined;
}

/** The module is loaded at run time, so its result is checked against EngineStartResult before it is trusted. */
export function checkStartResult(value: unknown): EngineStartResult | undefined {
  if (!value || typeof value !== "object") return undefined;
  const r = value as { ok?: unknown; reason?: unknown; port?: unknown; engine?: { url?: unknown; port?: unknown; stop?: unknown } };
  if (r.ok === true && r.engine && typeof r.engine === "object" && typeof r.engine.stop === "function" && typeof r.engine.url === "string") {
    return { ok: true, engine: r.engine as EngineHandle };
  }
  if (r.ok === false && (r.reason === "already-running" || r.reason === "port-in-use")) {
    return typeof r.port === "number" ? { ok: false, reason: r.reason, port: r.port } : { ok: false, reason: r.reason };
  }
  return undefined;
}

export function startOptionsFromEnv(env: Record<string, string | undefined>, signal: AbortSignal): EngineStartOptions {
  const opts: EngineStartOptions = { launchedBy: "desktop", signal, host: env[HOST_ENV.host] ?? "127.0.0.1" };
  if (env[ENV.home]) opts.home = env[ENV.home];
  const port = Number(env[ENV.port]);
  if (env[ENV.port] !== undefined && Number.isInteger(port) && port >= 0 && port < 65536) opts.port = port;
  if (env[ENV.webDist]) opts.webDistDir = env[ENV.webDist];
  if (env[ENV.resourcesDir]) opts.resourcesDir = env[ENV.resourcesDir];
  if (env[HOST_ENV.version]) opts.version = env[HOST_ENV.version];
  return opts;
}

export interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: "message", listener: (e: { data: unknown }) => void): unknown;
}

export interface EngineHostDeps {
  port: ParentPortLike;
  env: Record<string, string | undefined>;
  importModule: (specifier: string) => Promise<Record<string, unknown>>;
  exit: (code: number) => void;
  stopTimeoutMs?: number;
}

/**
 * Runs inside the Electron utilityProcess: loads the server module, calls its `startEngine`, and on engine.stop
 * aborts the signal, waits for `handle.stop()` (database closed) and exits. The shell sends engine.stop right after
 * POST /system/shutdown, so a shutdown the engine already started is joined, not repeated.
 */
export async function runEngineHost(deps: EngineHostDeps): Promise<void> {
  const spec = deps.env[HOST_ENV.engineModule] ?? DEFAULT_ENGINE_MODULE;
  const ctl = new AbortController();
  let handle: EngineHandle | undefined;
  let stopping = false;
  const post = (m: HostToShell) => deps.port.postMessage(m);

  const stopHandle = async () => {
    if (!handle) return;
    const timeout = new Promise((resolve) => setTimeout(resolve, deps.stopTimeoutMs ?? 6_000).unref?.());
    try {
      await Promise.race([handle.stop(), timeout]);
    } catch {
      // exiting anyway
    }
  };

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    ctl.abort();
    await stopHandle();
    deps.exit(0);
  };

  deps.port.on("message", (e) => {
    const m = e.data as Partial<ShellToHost> | undefined;
    if (m?.type === "engine.stop") void stop();
  });

  let mod: Record<string, unknown>;
  try {
    mod = await deps.importModule(spec);
  } catch (err) {
    post({ type: "engine.failed", error: `cannot load ${spec}: ${errorText(err)}` });
    deps.exit(1);
    return;
  }
  const start = startFunction(mod);
  if (!start) {
    post({ type: "engine.failed", error: `${spec} exports no startEngine (exports: ${Object.keys(mod).sort().join(", ") || "none"})` });
    deps.exit(1);
    return;
  }
  if (stopping) return;
  try {
    const raw: unknown = await start(startOptionsFromEnv(deps.env, ctl.signal));
    const result = checkStartResult(raw);
    if (!result) {
      post({ type: "engine.failed", error: `${spec} startEngine returned no EngineStartResult` });
      deps.exit(1);
      return;
    }
    if (!result.ok) {
      const failed: HostToShell = { type: "engine.failed", error: `engine refused to start: ${result.reason}${result.port !== undefined ? ` (port ${result.port})` : ""}`, reason: result.reason };
      if (result.port !== undefined) failed.port = result.port;
      post(failed);
      deps.exit(1);
      return;
    }
    handle = result.engine;
    post({ type: "engine.started", url: handle.url, port: handle.port });
    if (stopping) await stopHandle();
  } catch (err) {
    post({ type: "engine.failed", error: errorText(err) });
    deps.exit(1);
  }
}
