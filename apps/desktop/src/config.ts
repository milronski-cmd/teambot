import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_ENGINE_PORT, ENGINE_TASK_NAME, ENV, Settings } from "@teambot/contracts";

/** Launch argument used by the login item: start in the tray without opening the window. */
export const HIDDEN_ARG = "--hidden";
/** Used until the engine's settings are known: the contract default of Settings.pcAccessHotkey. */
export const DEFAULT_STOP_HOTKEY: string = Settings.shape.pcAccessHotkey.parse(undefined);

/** Shell-only overrides (tests and portable runs); the engine never reads these. */
export const DESKTOP_ENV = {
  engineModule: "TEAMBOT_ENGINE_MODULE",
  engineTask: "TEAMBOT_ENGINE_TASK",
  autostart: "TEAMBOT_DESKTOP_AUTOSTART",
} as const;

export interface DesktopConfig {
  /** Data home (ENV.home, default ~/.teambot). */
  home: string;
  host: "127.0.0.1";
  port: number;
  /** http://127.0.0.1:<port> */
  baseUrl: string;
  /** Module the engine host imports in the utilityProcess; it must export `startEngine` (contracts StartEngine). */
  engineModule: string;
  /** Scheduled Task that runs the engine as a background service when installed. */
  engineTaskName: string;
  /** Used until the engine's settings (pcAccessHotkey) are known. */
  defaultHotkey: string;
  /** Started by the login item: stay in the tray. */
  startHidden: boolean;
  logsDir: string;
  /** Chromium profile of the shell (cookies, cache), kept inside the data home. */
  profileDir: string;
  /** TEAMBOT_DESKTOP_AUTOSTART=0 keeps the shell from touching the login item (portable and test runs). */
  manageLoginItem: boolean;
}

export function parsePort(raw: string | undefined, fallback = DEFAULT_ENGINE_PORT): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}

export function resolveDesktopConfig(input: { env: Record<string, string | undefined>; argv: readonly string[]; home?: string }): DesktopConfig {
  const home = input.env[ENV.home] ?? input.home ?? join(homedir(), ".teambot");
  const port = parsePort(input.env[ENV.port]);
  return {
    home,
    host: "127.0.0.1",
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    engineModule: input.env[DESKTOP_ENV.engineModule] ?? "@teambot/server",
    engineTaskName: input.env[DESKTOP_ENV.engineTask] ?? ENGINE_TASK_NAME,
    defaultHotkey: DEFAULT_STOP_HOTKEY,
    startHidden: input.argv.includes(HIDDEN_ARG),
    logsDir: join(home, "logs"),
    profileDir: join(home, "desktop"),
    manageLoginItem: input.env[DESKTOP_ENV.autostart] !== "0",
  };
}
