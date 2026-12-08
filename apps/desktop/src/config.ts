import { homedir } from "node:os";
import { join } from "node:path";

/** Launch argument used by the login item: start in the tray without opening the window. */
export const HIDDEN_ARG = "--hidden";
// CONTRACT-PROPOSAL: export DEFAULT_ENGINE_PORT (8790, the port apps/web's dev proxy already targets) from contracts.
export const DEFAULT_ENGINE_PORT = 8790;
// CONTRACT-PROPOSAL: the Scheduled Task apps/server installs for the background service ("TeamBot\Engine",
// next to automation's "TeamBot\Wake").
export const DEFAULT_ENGINE_TASK = "\\TeamBot\\Engine";
export const DEFAULT_STOP_HOTKEY = "Ctrl+Alt+Pause";

export interface DesktopConfig {
  /** Data home (TEAMBOT_HOME, default ~/.teambot). */
  home: string;
  host: "127.0.0.1";
  port: number;
  /** http://127.0.0.1:<port> */
  baseUrl: string;
  /** Module the engine host imports in the utilityProcess (TEAMBOT_ENGINE_MODULE). */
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
  const home = input.env["TEAMBOT_HOME"] ?? input.home ?? join(homedir(), ".teambot");
  const port = parsePort(input.env["TEAMBOT_PORT"]);
  return {
    home,
    host: "127.0.0.1",
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    engineModule: input.env["TEAMBOT_ENGINE_MODULE"] ?? "@teambot/server",
    engineTaskName: input.env["TEAMBOT_ENGINE_TASK"] ?? DEFAULT_ENGINE_TASK,
    defaultHotkey: DEFAULT_STOP_HOTKEY,
    startHidden: input.argv.includes(HIDDEN_ARG),
    logsDir: join(home, "logs"),
    profileDir: join(home, "desktop"),
    manageLoginItem: input.env["TEAMBOT_DESKTOP_AUTOSTART"] !== "0",
  };
}
