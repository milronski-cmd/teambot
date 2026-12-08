// Adapted from OpenMausBot electron/cua.mjs and electron/cua-linux-runtime.cjs
// (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors): driver discovery on Windows,
// the embedded `serve` / `mcp --embedded --socket` pairing and the driver environment.
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const HOST_BUNDLE_ID = "com.teambot.app";

/** Telemetry and self-update off: the driver must not phone home or change under us. */
export const CUA_ENV: Record<string, string> = {
  CUA_DRIVER_RS_TELEMETRY_ENABLED: "false",
  CUA_DRIVER_RS_UPDATE_CHECK: "false",
};

export interface CuaDiscovery {
  platform: NodeJS.Platform;
  env: Record<string, string | undefined>;
  home: string;
  exists: (p: string) => boolean;
}

const defaults = (): CuaDiscovery => ({ platform: process.platform, env: process.env, home: homedir(), exists: existsSync });

/** CUA_DRIVER_PATH, else where the cua-driver installer puts it. Undefined when host control is unavailable. */
export function findCuaDriver(d: CuaDiscovery = defaults()): string | undefined {
  const override = d.env["CUA_DRIVER_PATH"];
  if (override) return d.exists(override) ? override : undefined;
  const candidates = d.platform === "win32"
    ? [
        join(d.home, ".cua-driver", "packages", "current", "cua-driver.exe"),
        join(d.env["LOCALAPPDATA"] ?? join(d.home, "AppData", "Local"), "Programs", "CuaDriver", "cua-driver.exe"),
      ]
    : d.platform === "darwin"
      ? ["/Applications/CuaDriver.app/Contents/MacOS/cua-driver"]
      : [join(d.home, ".cua-driver", "packages", "current", "cua-driver"), "/usr/local/bin/cua-driver"];
  return candidates.find((p) => d.exists(p));
}

/** Private daemon endpoint: a named pipe on Windows, a socket file elsewhere. */
export function cuaSocketPath(platform: NodeJS.Platform = process.platform, pid = process.pid, tmp = tmpdir()): string {
  if (platform === "win32") return `\\\\.\\pipe\\teambot-cua-${pid}`;
  const preferred = join(tmp, `teambot-cua-${pid}.sock`);
  return preferred.length < 100 ? preferred : `/tmp/teambot-cua-${pid}.sock`;
}

export interface CuaCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** The host-owned daemon. It exits when our end of its stdin closes, so it cannot outlive the engine. */
export function cuaServeCommand(binary: string, socket: string, pidFile: string): CuaCommand {
  return {
    command: binary,
    args: ["serve", "--embedded", "--socket", socket, "--pid-file", pidFile, "--permission-mode", "standard"],
    env: { ...CUA_ENV, CUA_DRIVER_EMBEDDED: "1", CUA_DRIVER_HOST_BUNDLE_ID: HOST_BUNDLE_ID, CUA_DRIVER_PARENT_LIVENESS_STDIN: "1" },
  };
}

/** The driver's stdio MCP proxy; it executes nothing itself and forwards to the daemon. */
export function cuaMcpCommand(binary: string, socket: string): CuaCommand {
  return {
    command: binary,
    args: ["mcp", "--embedded", "--socket", socket],
    env: { ...CUA_ENV, CUA_DRIVER_EMBEDDED: "1", CUA_DRIVER_HOST_BUNDLE_ID: HOST_BUNDLE_ID },
  };
}

/** Driver tools that only look. Everything else that is allowed takes mouse or keyboard. */
export const HOST_READ_TOOLS = new Set([
  "screenshot", "get_accessibility_tree", "get_window_state", "get_desktop_state", "list_windows", "list_apps", "get_screen_size", "zoom",
]);

/** Driver tools that act on the desktop and are offered to agents. Upkeep, recording and batch runners are not. */
export const HOST_ACTION_TOOLS = new Set([
  "click", "double_click", "right_click", "drag", "scroll", "type_text", "press_key", "hotkey", "move_cursor", "launch_app", "bring_to_front", "set_value",
]);
