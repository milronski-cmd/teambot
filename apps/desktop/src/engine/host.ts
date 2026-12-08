import { errorText } from "../log.ts";

/**
 * What the engine host passes to the server's start function.
 * CONTRACT-PROPOSAL: apps/server exports `startEngine(opts: EngineStartOptions): Promise<EngineHandle>` from its
 * package entry, so the desktop shell, the Scheduled Task and `pnpm dev` start the same composition root.
 */
export interface EngineStartOptions {
  home: string;
  host: string;
  port: number;
  /** Built dashboard (apps/web/dist, or resources/web in the installed app). */
  webDistDir?: string;
  /** Root holding prompts/ and templates/ in the installed app (CONTRACT-PROPOSAL: TEAMBOT_RESOURCES_DIR). */
  resourcesDir?: string;
  version?: string;
  /** Aborted when the shell asks the engine to stop. */
  signal: AbortSignal;
  /** Tells the server it runs under the desktop shell (no tray of its own, shutdown via the shell). */
  launchedBy: "desktop";
}

export interface EngineHandle {
  url?: string;
  close?(): unknown;
  stop?(): unknown;
}

export type EngineStart = (opts: EngineStartOptions) => unknown;

/**
 * What a start function resolved to: a handle, a wrapped one ({ ok: true, engine }), or a refusal
 * ({ ok: false, reason }, e.g. "already-running" or "port-in-use"), which must not count as started.
 */
export function unwrapStartResult(result: unknown): { handle?: EngineHandle } | { refused: string } {
  if (!result || typeof result !== "object") return {};
  const r = result as { ok?: unknown; reason?: unknown; port?: unknown; engine?: unknown };
  if (r.ok === false) {
    const reason = typeof r.reason === "string" ? r.reason : "refused";
    return { refused: `engine refused to start: ${reason}${typeof r.port === "number" ? ` (port ${r.port})` : ""}` };
  }
  if (r.ok === true && r.engine && typeof r.engine === "object") return { handle: r.engine as EngineHandle };
  return { handle: result as EngineHandle };
}

export const START_EXPORTS = ["startEngine", "start", "main"] as const;

export type HostToShell =
  | { type: "engine.loaded"; module: string; start: string | null; exports: string[] }
  | { type: "engine.started"; via: string; url?: string }
  | { type: "engine.failed"; error: string };

export type ShellToHost = { type: "engine.stop" };

export function isHostMessage(m: unknown): m is HostToShell {
  return typeof m === "object" && m !== null && typeof (m as { type?: unknown }).type === "string"
    && ["engine.loaded", "engine.started", "engine.failed"].includes((m as { type: string }).type);
}

/** The adapter: whichever of startEngine / start / main / default the server module exports. */
export function pickStart(mod: Record<string, unknown>): { name: string; fn: EngineStart } | undefined {
  for (const name of START_EXPORTS) {
    const fn = mod[name];
    if (typeof fn === "function") return { name, fn: fn as EngineStart };
  }
  if (typeof mod["default"] === "function") return { name: "default", fn: mod["default"] as EngineStart };
  return undefined;
}

export function startOptionsFromEnv(env: Record<string, string | undefined>, signal: AbortSignal): EngineStartOptions {
  const port = Number(env["TEAMBOT_PORT"]);
  const opts: EngineStartOptions = {
    home: env["TEAMBOT_HOME"] ?? "",
    host: env["TEAMBOT_HOST"] ?? "127.0.0.1",
    port: Number.isInteger(port) && port > 0 ? port : 0,
    signal,
    launchedBy: "desktop",
  };
  if (env["TEAMBOT_WEB_DIST"]) opts.webDistDir = env["TEAMBOT_WEB_DIST"];
  if (env["TEAMBOT_RESOURCES_DIR"]) opts.resourcesDir = env["TEAMBOT_RESOURCES_DIR"];
  if (env["TEAMBOT_VERSION"]) opts.version = env["TEAMBOT_VERSION"];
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

/** Runs inside the Electron utilityProcess: loads the server module, starts it and stops it on request. */
export async function runEngineHost(deps: EngineHostDeps): Promise<void> {
  const spec = deps.env["TEAMBOT_ENGINE_MODULE"] ?? "@teambot/server";
  const ctl = new AbortController();
  let handle: EngineHandle | undefined;
  let stopping = false;

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    ctl.abort();
    const close = handle?.close ?? handle?.stop;
    if (close) {
      const timeout = new Promise((resolve) => setTimeout(resolve, deps.stopTimeoutMs ?? 5_000).unref?.());
      try {
        await Promise.race([Promise.resolve(close.call(handle)), timeout]);
      } catch {
        // exiting anyway
      }
    }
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
    deps.port.postMessage({ type: "engine.failed", error: `cannot load ${spec}: ${errorText(err)}` } satisfies HostToShell);
    deps.exit(1);
    return;
  }
  const start = pickStart(mod);
  deps.port.postMessage({ type: "engine.loaded", module: spec, start: start?.name ?? null, exports: Object.keys(mod).sort() } satisfies HostToShell);
  if (!start || stopping) return;
  try {
    const result = unwrapStartResult(await start.fn(startOptionsFromEnv(deps.env, ctl.signal)));
    if ("refused" in result) {
      deps.port.postMessage({ type: "engine.failed", error: result.refused } satisfies HostToShell);
      deps.exit(1);
      return;
    }
    handle = result.handle;
    const msg: HostToShell = { type: "engine.started", via: start.name };
    if (typeof handle?.url === "string") msg.url = handle.url;
    deps.port.postMessage(msg);
    if (stopping) await (handle?.close ?? handle?.stop)?.call(handle);
  } catch (err) {
    deps.port.postMessage({ type: "engine.failed", error: errorText(err) } satisfies HostToShell);
    deps.exit(1);
  }
}
