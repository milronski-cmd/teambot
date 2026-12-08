// Adapted from OpenMausBot electron/open-at-login.mjs (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)
import type { SpawnOptions, ChildProcess } from "node:child_process";
import { HIDDEN_ARG } from "./config.ts";
import type { DesktopPrefs } from "./prefs.ts";

export interface LoginItemApp {
  readonly isPackaged: boolean;
  getLoginItemSettings(options?: { args?: string[] }): { openAtLogin: boolean };
  setLoginItemSettings(settings: { openAtLogin: boolean; args?: string[]; name?: string }): void;
}

export const LOGIN_ITEM_NAME = "TeamBot";

export interface AutostartPlan {
  /** Register the shell at sign-in (tray, stop hotkey and PC-control indicator must run whenever agents can). */
  loginItem: boolean;
  /** "service": the engine has its own Scheduled Task; the shell attaches to it instead of forking one. */
  engine: "own" | "service";
}

/**
 * The shell always starts at sign-in unless the user turned that off, also when the engine runs as a Scheduled
 * Task: the stop hotkey and the "agent bedient je pc" indicator live in the shell, not in the engine.
 */
export function planAutostart(input: { packaged: boolean; userChoice: boolean | undefined; taskInstalled: boolean }): AutostartPlan {
  return {
    loginItem: input.packaged && input.userChoice !== false,
    engine: input.taskInstalled ? "service" : "own",
  };
}

export interface AutostartDeps {
  app: LoginItemApp;
  prefs: DesktopPrefs;
  platform: NodeJS.Platform;
  taskInstalled: () => Promise<boolean>;
  /** False: never read or write the login item (TEAMBOT_DESKTOP_AUTOSTART=0). Default true. */
  manage?: boolean;
}

export interface Autostart {
  apply(): Promise<AutostartPlan>;
  /** Undefined when a login item is not available (unpackaged dev run, unsupported platform). */
  enabled(): boolean | undefined;
  set(on: boolean): void;
}

export function createAutostart(deps: AutostartDeps): Autostart {
  const available = () => deps.manage !== false && deps.app.isPackaged && (deps.platform === "win32" || deps.platform === "darwin");
  const write = (on: boolean) => {
    if (!available()) return;
    const settings = deps.platform === "win32" ? { openAtLogin: on, args: [HIDDEN_ARG], name: LOGIN_ITEM_NAME } : { openAtLogin: on };
    if (deps.app.getLoginItemSettings(deps.platform === "win32" ? { args: [HIDDEN_ARG] } : undefined).openAtLogin !== on) {
      deps.app.setLoginItemSettings(settings);
    }
  };
  return {
    async apply() {
      let taskInstalled = false;
      try {
        taskInstalled = await deps.taskInstalled();
      } catch {
        taskInstalled = false;
      }
      const plan = planAutostart({ packaged: available(), userChoice: deps.prefs.get().openAtLogin, taskInstalled });
      try {
        if (available()) write(plan.loginItem);
      } catch {
        // a locked-down registry must not stop the shell from starting
      }
      return plan;
    },
    enabled() {
      if (!available()) return undefined;
      try {
        return deps.app.getLoginItemSettings(deps.platform === "win32" ? { args: [HIDDEN_ARG] } : undefined).openAtLogin;
      } catch {
        return undefined;
      }
    },
    set(on) {
      deps.prefs.update({ openAtLogin: on });
      try {
        write(on);
      } catch {
        // see apply()
      }
    },
  };
}

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

/** True when the engine's Scheduled Task exists (schtasks /Query exits 0). Always false off Windows. */
export function scheduledTaskInstalled(deps: { spawn: SpawnFn; name: string; platform: NodeJS.Platform; timeoutMs?: number }): Promise<boolean> {
  if (deps.platform !== "win32") return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const proc = deps.spawn("schtasks.exe", ["/Query", "/TN", deps.name], { shell: false, windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => {
      proc.kill();
      finish(false);
    }, deps.timeoutMs ?? 5_000);
    proc.on("error", () => finish(false));
    proc.on("exit", (code) => finish(code === 0));
  });
}
