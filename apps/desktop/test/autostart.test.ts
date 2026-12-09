import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { claimSingleInstance, createAutostart, createDesktopPrefs, planAutostart, scheduledTaskInstalled } from "../src/index.ts";
import { tempDirs } from "./temp-dirs.ts";

const prefsDir = tempDirs("tb-desktop-prefs-");
const prefsFile = () => join(prefsDir(), "desktop.json");

const fakeApp = (packaged: boolean) => {
  let on = false;
  return {
    isPackaged: packaged,
    getLoginItemSettings: vi.fn(() => ({ openAtLogin: on })),
    setLoginItemSettings: vi.fn((s: { openAtLogin: boolean }) => void (on = s.openAtLogin)),
  };
};

describe("autostart", () => {
  it("plans: shell at sign-in unless the user said no; engine attaches to the Scheduled Task when installed", () => {
    expect(planAutostart({ packaged: true, userChoice: undefined, taskInstalled: false })).toEqual({ loginItem: true, engine: "own" });
    expect(planAutostart({ packaged: true, userChoice: undefined, taskInstalled: true })).toEqual({ loginItem: true, engine: "service" });
    expect(planAutostart({ packaged: true, userChoice: false, taskInstalled: true })).toEqual({ loginItem: false, engine: "service" });
    expect(planAutostart({ packaged: false, userChoice: true, taskInstalled: false })).toEqual({ loginItem: false, engine: "own" });
  });

  it("registers the hidden login item when packaged, and follows the user's switch", async () => {
    const app = fakeApp(true);
    const prefs = createDesktopPrefs({ file: prefsFile() });
    const a = createAutostart({ app, prefs, platform: "win32", taskInstalled: async () => true });
    await expect(a.apply()).resolves.toEqual({ loginItem: true, engine: "service" });
    expect(app.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true, args: ["--hidden"], name: "TeamBot" });
    expect(a.enabled()).toBe(true);
    a.set(false);
    expect(a.enabled()).toBe(false);
    expect(prefs.get().openAtLogin).toBe(false);
    await a.apply();
    expect(a.enabled()).toBe(false);
  });

  it("leaves the login item alone when TEAMBOT_DESKTOP_AUTOSTART=0", async () => {
    const app = fakeApp(true);
    const a = createAutostart({ app, prefs: createDesktopPrefs({ file: prefsFile() }), platform: "win32", taskInstalled: async () => false, manage: false });
    await a.apply();
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    expect(app.getLoginItemSettings).not.toHaveBeenCalled();
    expect(a.enabled()).toBeUndefined();
  });

  it("does nothing in an unpackaged dev run (would register electron.exe)", async () => {
    const app = fakeApp(false);
    const a = createAutostart({ app, prefs: createDesktopPrefs({ file: prefsFile() }), platform: "win32", taskInstalled: async () => { throw new Error("no schtasks"); } });
    await expect(a.apply()).resolves.toEqual({ loginItem: false, engine: "own" });
    expect(app.setLoginItemSettings).not.toHaveBeenCalled();
    expect(a.enabled()).toBeUndefined();
  });

  it("queries the Scheduled Task with schtasks, hidden and without a shell", async () => {
    const spawnFn = vi.fn((_c: string, _a: readonly string[]) => {
      const p = new EventEmitter() as EventEmitter & { kill(): boolean };
      p.kill = () => true;
      setImmediate(() => p.emit("exit", spawnFn.mock.calls.length === 1 ? 0 : 1));
      return p as unknown as ChildProcess;
    });
    await expect(scheduledTaskInstalled({ spawn: spawnFn, name: "\\TeamBot\\Engine", platform: "win32" })).resolves.toBe(true);
    await expect(scheduledTaskInstalled({ spawn: spawnFn, name: "\\TeamBot\\Engine", platform: "win32" })).resolves.toBe(false);
    expect(spawnFn.mock.calls[0]).toEqual(["schtasks.exe", ["/Query", "/TN", "\\TeamBot\\Engine"], { shell: false, windowsHide: true, stdio: "ignore" }]);
    await expect(scheduledTaskInstalled({ spawn: spawnFn, name: "x", platform: "linux" })).resolves.toBe(false);
  });
});

describe("single instance and prefs", () => {
  it("a second launch quits and hands its argv to the first", () => {
    const listeners: ((e: unknown, argv: string[]) => void)[] = [];
    const first = { requestSingleInstanceLock: () => true, on: (_: "second-instance", l: (e: unknown, argv: string[]) => void) => listeners.push(l), quit: vi.fn() };
    const onSecond = vi.fn();
    expect(claimSingleInstance({ app: first, onSecondInstance: onSecond })).toBe(true);
    listeners[0]!({}, ["TeamBot.exe"]);
    expect(onSecond).toHaveBeenCalledWith(["TeamBot.exe"]);
    const second = { requestSingleInstanceLock: () => false, on: vi.fn(), quit: vi.fn() };
    expect(claimSingleInstance({ app: second, onSecondInstance: onSecond })).toBe(false);
    expect(second.quit).toHaveBeenCalled();
  });

  it("prefs survive a restart and tolerate a corrupt file", () => {
    const file = prefsFile();
    createDesktopPrefs({ file }).update({ trayHintShown: true });
    expect(createDesktopPrefs({ file }).get()).toEqual({ trayHintShown: true });
    expect(createDesktopPrefs({ file: join(tmpdir(), "does-not-exist", "x.json") }).get()).toEqual({});
  });
});
