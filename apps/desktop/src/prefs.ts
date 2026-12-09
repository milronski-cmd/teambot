import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { WindowBounds } from "./ui/window.ts";

export interface DesktopPrefsData {
  /** The user's own choice for "start at sign-in"; absent = default (on). */
  openAtLogin?: boolean;
  /** The "TeamBot keeps running in the tray" toast was shown once. */
  trayHintShown?: boolean;
  /** Keep the PC from sleeping while agents work; absent = default (on). */
  keepAwake?: boolean;
  /** Last position and size of the dashboard window. */
  window?: WindowBounds;
  /** Settings.theme as last read from the engine: the window opens in it before the engine answers. */
  theme?: "system" | "light" | "dark";
}

export interface DesktopPrefs {
  get(): DesktopPrefsData;
  update(patch: Partial<DesktopPrefsData>): DesktopPrefsData;
}

/** <TEAMBOT_HOME>/desktop.json, written atomically (temp file + rename). */
export function createDesktopPrefs(deps: { file: string }): DesktopPrefs {
  const read = (): DesktopPrefsData => {
    try {
      const v = JSON.parse(readFileSync(deps.file, "utf8")) as unknown;
      return v && typeof v === "object" ? (v as DesktopPrefsData) : {};
    } catch {
      return {};
    }
  };
  let cache = read();
  return {
    get: () => cache,
    update(patch) {
      cache = { ...cache, ...patch };
      try {
        mkdirSync(dirname(deps.file), { recursive: true });
        const tmp = `${deps.file}.tmp`;
        writeFileSync(tmp, JSON.stringify(cache, null, 2));
        renameSync(tmp, deps.file);
      } catch {
        // prefs are a convenience; the in-memory value still applies this session
      }
      return cache;
    },
  };
}
