import type { Translate } from "../i18n.ts";
import { errorText, silentLog, type Log } from "../log.ts";
import { formatHotkey, parseHotkey, toElectronAccelerator, toWin32Bindings, type Win32Binding } from "./parse.ts";
import type { Win32HotkeyHelper, Win32HotkeyResult } from "./win32-helper.ts";

/** Why a hotkey is not active; shown to the user as i18n key hotkey.problem.<problem>. */
export type HotkeyProblem = "invalid" | "taken" | "unsupported" | "failed" | "lost";

export interface HotkeyStatus {
  /** As configured, e.g. "Ctrl+Alt+Pause". */
  hotkey: string;
  active: boolean;
  backend: "electron" | "win32" | "none";
  problem?: HotkeyProblem;
  /** Technical detail for the log (not translated). */
  reason?: string;
}

export function hotkeyProblemText(t: Translate, s: HotkeyStatus): string {
  return t(`hotkey.problem.${s.problem ?? "failed"}`, { reason: s.reason ?? "" });
}

export interface StopHotkeyDeps {
  /** Electron's globalShortcut. */
  globalShortcut: { register(accelerator: string, callback: () => void): boolean; unregister(accelerator: string): void };
  /** Win32 RegisterHotKey helper for keys Electron cannot register (Pause). Absent off Windows. */
  win32?: (bindings: Win32Binding[], onHotkey: () => void, onExit: (reason: string) => void) => Win32HotkeyHelper;
  onPress: () => void;
  /** The status changed outside set(): the Win32 helper stopped on its own. */
  onChange?: (s: HotkeyStatus) => void;
  log?: Log;
  /** Presses closer together than this count once (key repeat, double press). Default 1500 ms. */
  debounceMs?: number;
  now?: () => number;
}

export interface StopHotkey {
  /** (Re)registers; resolves with what is active now. Never throws. */
  set(hotkey: string): Promise<HotkeyStatus>;
  status(): HotkeyStatus;
  dispose(): void;
}

/** The global "stop all agents" hotkey (plan 8.6). */
export function createStopHotkey(deps: StopHotkeyDeps): StopHotkey {
  const log = deps.log ?? silentLog;
  const debounceMs = deps.debounceMs ?? 1_500;
  const now = deps.now ?? Date.now;
  let lastPress = -Infinity;
  let current: HotkeyStatus = { hotkey: "", active: false, backend: "none" };
  let electronAccel: string | undefined;
  let helper: Win32HotkeyHelper | undefined;
  let seq = 0;

  const press = () => {
    const t = now();
    if (t - lastPress < debounceMs) return;
    lastPress = t;
    try {
      deps.onPress();
    } catch (err) {
      log.error("stop hotkey handler failed", err);
    }
  };

  const release = () => {
    if (electronAccel) {
      try {
        deps.globalShortcut.unregister(electronAccel);
      } catch {
        // already gone
      }
    }
    electronAccel = undefined;
    helper?.stop();
    helper = undefined;
  };

  return {
    async set(hotkey) {
      const mine = ++seq;
      const parsed = parseHotkey(hotkey);
      if (parsed && current.active && formatHotkey(parsed) === current.hotkey) return current;
      release();
      if (!parsed) {
        current = { hotkey, active: false, backend: "none", problem: "invalid", reason: "not a valid hotkey" };
        return current;
      }
      const name = formatHotkey(parsed);
      const accel = toElectronAccelerator(parsed);
      if (accel) {
        let ok = false;
        let problem: HotkeyProblem = "taken";
        let reason = "already in use by another program";
        try {
          ok = deps.globalShortcut.register(accel, press);
        } catch (err) {
          problem = "failed";
          reason = err instanceof Error ? err.message : String(err);
        }
        if (ok) electronAccel = accel;
        current = ok ? { hotkey: name, active: true, backend: "electron" } : { hotkey: name, active: false, backend: "electron", problem, reason };
        return current;
      }
      const bindings = toWin32Bindings(parsed);
      if (!deps.win32 || !bindings) {
        current = { hotkey: name, active: false, backend: "none", problem: "unsupported", reason: "this key cannot be registered on this system" };
        return current;
      }
      const h: Win32HotkeyHelper = deps.win32(bindings, press, (reason) => {
        if (helper !== h || !current.active) return;
        helper = undefined;
        current = { hotkey: name, active: false, backend: "win32", problem: "lost", reason };
        deps.onChange?.(current);
      });
      helper = h;
      const r: Win32HotkeyResult = await h.start().catch((err: unknown) => ({ ok: false, reason: errorText(err) }));
      if (mine !== seq) {
        if (helper !== h) h.stop();
        return current;
      }
      current = r.ok ? { hotkey: name, active: true, backend: "win32" } : { hotkey: name, active: false, backend: "win32", problem: r.taken ? "taken" : "failed", reason: r.reason };
      if (!r.ok) {
        h.stop();
        helper = undefined;
      }
      return current;
    },
    status: () => current,
    dispose() {
      seq++;
      release();
      current = { ...current, active: false };
    },
  };
}
