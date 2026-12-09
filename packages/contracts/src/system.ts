import { z } from "zod";

/**
 * How the engine is started and found. One composition root (apps/server startEngine) serves the desktop shell
 * (Electron utilityProcess), the Windows Scheduled Task ("teambot serve") and `pnpm dev`.
 */

/** Loopback port of the engine (desktop shell and the web dev proxy use it; TeamBot 4 keeps 4747 next to it). Override with ENV.port. */
export const DEFAULT_ENGINE_PORT = 4848;

/** Environment variables every launcher honours. Packages never read them: the composition root passes paths. */
export const ENV = {
  /** Data home (default ~/.teambot). */
  home: "TEAMBOT_HOME",
  port: "TEAMBOT_PORT",
  /** Root holding prompts/, templates/ and skills/ (repo root in dev, resources/ in the installed app). */
  resourcesDir: "TEAMBOT_RESOURCES_DIR",
  /** Built dashboard (apps/web/dist). */
  webDist: "TEAMBOT_WEB_DIST",
} as const;

/** Windows Scheduled Tasks (folder \TeamBot\). */
export const ENGINE_TASK_NAME = "\\TeamBot\\Engine";
export const WAKE_TASK_NAME = "\\TeamBot\\Wake";

/** Cookie the loopback bootstrap (GET /session) sets for the dashboard; HttpOnly, SameSite=Strict. */
export const SESSION_COOKIE = "tb_session";
/**
 * Cookie with a paired device's token for the dashboard on that device (the iPhone app's web view, a paired browser):
 * set by POST /devices/dashboard-session, HttpOnly, SameSite=Strict, host-only, for DEVICE_COOKIE_MAX_AGE_S seconds
 * (it outlives an app restart). Accepted only on GET and HEAD (pages, assets, streams, reads), so it can never change
 * anything; writes need the Authorization header. Every request checks it against the live device record, so
 * unpairing the device ends it at once, whatever its age.
 */
export const DEVICE_COOKIE = "tb_device";
/** Lifetime of DEVICE_COOKIE: 30 days. */
export const DEVICE_COOKIE_MAX_AGE_S = 30 * 24 * 60 * 60;
/** localStorage key of a paired device's token in the dashboard (the iPhone app's web view puts it there). */
export const DEVICE_TOKEN_STORAGE_KEY = "teambot.token";
/** File in TEAMBOT_HOME with the current local session token (rewritten on every start). */
export const SESSION_TOKEN_FILE = "session-token";

export interface EngineStartOptions {
  home?: string;
  /** Default 127.0.0.1. */
  host?: string;
  /** Default DEFAULT_ENGINE_PORT. */
  port?: number;
  webDistDir?: string;
  resourcesDir?: string;
  version?: string;
  /** Aborting it stops the engine (same as handle.stop()). */
  signal?: AbortSignal;
  launchedBy: "desktop" | "service" | "cli" | "dev";
  /** Demo data and in-memory fakes instead of the real packages. */
  fake?: boolean;
}

export interface EngineHandle {
  url: string;
  port: number;
  /** Graceful shutdown in the documented order; resolves when the database is closed. */
  stop(): Promise<void>;
}

export type EngineStartResult = { ok: true; engine: EngineHandle } | { ok: false; reason: "already-running" | "port-in-use"; port?: number };

/** `apps/server` exports this as `startEngine` from its package entry. */
export type StartEngine = (opts: EngineStartOptions) => Promise<EngineStartResult>;

/**
 * Presence report from the desktop shell (POST /presence, at least every 60 s while it runs). The Notifier uses it
 * to decide pc vs phone; the computer package uses it as the user-idle signal and as proof that the indicator and
 * stop hotkey are up: host input tools refuse to run without a report from the last 90 s.
 */
export const Presence = z.object({
  idleSeconds: z.number().nonnegative(),
  locked: z.boolean(),
  shell: z.enum(["desktop"]).default("desktop"),
});
export type Presence = z.infer<typeof Presence>;

export const Where = z.enum(["pc", "away", "unknown"]);
export type Where = z.infer<typeof Where>;
