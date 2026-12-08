import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  createStopHotkey, createWin32HotkeyHelper, formatHotkey, hotkeyProblemText, parseHelperLine, parseHotkey, toElectronAccelerator, toWin32Bindings,
  type HotkeyStatus, type Win32HotkeyHelper,
} from "../src/index.ts";
import { nl } from "./helpers.ts";

describe("parseHotkey", () => {
  it("parses the default Ctrl+Alt+Pause and aliases", () => {
    expect(parseHotkey("Ctrl+Alt+Pause")).toEqual({ modifiers: ["ctrl", "alt"], key: "Pause" });
    expect(parseHotkey("alt + control + break")).toEqual({ modifiers: ["ctrl", "alt"], key: "Pause" });
    expect(parseHotkey("CmdOrCtrl+Shift+f12")).toEqual({ modifiers: ["ctrl", "shift"], key: "F12" });
    expect(parseHotkey("Win+Esc")).toEqual({ modifiers: ["super"], key: "Escape" });
    expect(formatHotkey(parseHotkey("control+alt+pause")!)).toBe("Ctrl+Alt+Pause");
  });

  it("rejects malformed hotkeys", () => {
    for (const bad of ["", "Ctrl+Alt", "Ctrl+Hyper+X", "Ctrl+F25", "Ctrl+Alt+Ctrl", "Ctrl+Alt+Foo"]) expect(parseHotkey(bad)).toBeUndefined();
  });

  it("maps to Electron accelerators except for Pause", () => {
    expect(toElectronAccelerator(parseHotkey("Ctrl+Alt+F12")!)).toBe("Control+Alt+F12");
    expect(toElectronAccelerator(parseHotkey("Ctrl+Alt+Pause")!)).toBeUndefined();
  });

  it("maps Ctrl+...+Pause to both VK_PAUSE and VK_CANCEL (Ctrl+Break)", () => {
    expect(toWin32Bindings(parseHotkey("Ctrl+Alt+Pause")!)).toEqual([
      { mods: 0x4000 | 0x2 | 0x1, vk: 0x13 },
      { mods: 0x4000 | 0x2 | 0x1, vk: 0x03 },
    ]);
    expect(toWin32Bindings(parseHotkey("Shift+Pause")!)).toEqual([{ mods: 0x4000 | 0x4, vk: 0x13 }]);
    expect(toWin32Bindings(parseHotkey("Ctrl+Alt+F24")!)).toEqual([{ mods: 0x4003, vk: 0x87 }]);
    expect(toWin32Bindings(parseHotkey("Win+K")!)).toEqual([{ mods: 0x4008, vk: 75 }]);
  });
});

const fakeShortcut = (accept = true) => {
  const registered = new Map<string, () => void>();
  return {
    registered,
    register: vi.fn((accel: string, cb: () => void) => {
      if (!accept) return false;
      registered.set(accel, cb);
      return true;
    }),
    unregister: vi.fn((accel: string) => void registered.delete(accel)),
  };
};

const fakeHelper = (result: Awaited<ReturnType<Win32HotkeyHelper["start"]>>) => {
  const made: { bindings: unknown; fire: () => void; exit: (reason: string) => void; stop: ReturnType<typeof vi.fn> }[] = [];
  const factory = (bindings: unknown, onHotkey: () => void, onExit: (reason: string) => void): Win32HotkeyHelper => {
    const stop = vi.fn();
    made.push({ bindings, fire: onHotkey, exit: onExit, stop });
    return { start: async () => result, stop };
  };
  return { made, factory };
};

describe("createStopHotkey", () => {
  it("uses globalShortcut for keys Electron supports and debounces presses", async () => {
    const gs = fakeShortcut();
    const onPress = vi.fn();
    let now = 0;
    const hk = createStopHotkey({ globalShortcut: gs, onPress, now: () => now });
    const st = await hk.set("Ctrl+Alt+F12");
    expect(st).toEqual({ hotkey: "Ctrl+Alt+F12", active: true, backend: "electron" });
    const cb = gs.registered.get("Control+Alt+F12")!;
    cb();
    now = 500;
    cb();
    now = 2_000;
    cb();
    expect(onPress).toHaveBeenCalledTimes(2);
  });

  it("uses the Win32 helper for Ctrl+Alt+Pause", async () => {
    const gs = fakeShortcut();
    const helper = fakeHelper({ ok: true, registered: 2 });
    const onPress = vi.fn();
    const hk = createStopHotkey({ globalShortcut: gs, win32: helper.factory, onPress });
    expect(await hk.set("Ctrl+Alt+Pause")).toEqual({ hotkey: "Ctrl+Alt+Pause", active: true, backend: "win32" });
    expect(gs.register).not.toHaveBeenCalled();
    helper.made[0]!.fire();
    expect(onPress).toHaveBeenCalledOnce();
    expect(await hk.set("ctrl+alt+break")).toMatchObject({ active: true });
    expect(helper.made).toHaveLength(1);
  });

  it("reports why a hotkey is not active instead of throwing", async () => {
    const taken = createStopHotkey({ globalShortcut: fakeShortcut(false), onPress: () => {} });
    expect(await taken.set("Ctrl+Alt+F12")).toMatchObject({ active: false, problem: "taken", reason: "already in use by another program" });
    const noWin32 = createStopHotkey({ globalShortcut: fakeShortcut(), onPress: () => {} });
    expect(await noWin32.set("Ctrl+Alt+Pause")).toMatchObject({ active: false, backend: "none", problem: "unsupported" });
    expect(await noWin32.set("nonsense+")).toMatchObject({ active: false, problem: "invalid", reason: "not a valid hotkey" });
    const helper = fakeHelper({ ok: false, reason: "already in use by another program", taken: true });
    const failing = createStopHotkey({ globalShortcut: fakeShortcut(), win32: helper.factory, onPress: () => {} });
    const st = await failing.set("Ctrl+Alt+Pause");
    expect(st).toMatchObject({ active: false, backend: "win32", problem: "taken" });
    expect(helper.made[0]!.stop).toHaveBeenCalled();
    expect(hotkeyProblemText(nl, st)).toBe("een ander programma gebruikt deze toets al");
    expect(hotkeyProblemText(nl, { hotkey: "X", active: false, backend: "win32", problem: "failed", reason: "RegisterHotKey failed (5)" })).toBe("registreren is mislukt (RegisterHotKey failed (5))");
  });

  it("reports a Win32 helper that stops on its own (the hotkey no longer works), but not one it stopped itself", async () => {
    const helper = fakeHelper({ ok: true, registered: 2 });
    const changes: HotkeyStatus[] = [];
    const hk = createStopHotkey({ globalShortcut: fakeShortcut(), win32: helper.factory, onPress: () => {}, onChange: (s) => changes.push(s) });
    await hk.set("Ctrl+Alt+Pause");
    helper.made[0]!.exit("helper exited (1)");
    expect(hk.status()).toMatchObject({ active: false, problem: "lost", reason: "helper exited (1)" });
    expect(changes).toHaveLength(1);
    await hk.set("Ctrl+Alt+Pause");
    expect(hk.status().active).toBe(true);
    await hk.set("Ctrl+Alt+F11");
    helper.made[1]!.exit("helper exited (1)");
    expect(changes).toHaveLength(1);
    expect(hk.status()).toMatchObject({ active: true, hotkey: "Ctrl+Alt+F11" });
  });

  it("set() never throws, also when the Win32 helper cannot be spawned", async () => {
    const hk = createStopHotkey({
      globalShortcut: fakeShortcut(),
      win32: () => ({ start: () => Promise.reject(new Error("spawn EINVAL")), stop: vi.fn() }),
      onPress: () => {},
    });
    await expect(hk.set("Ctrl+Alt+Pause")).resolves.toMatchObject({ active: false, problem: "failed", reason: "spawn EINVAL" });
  });

  it("switching hotkeys releases the old registration", async () => {
    const gs = fakeShortcut();
    const helper = fakeHelper({ ok: true, registered: 2 });
    const hk = createStopHotkey({ globalShortcut: gs, win32: helper.factory, onPress: () => {} });
    await hk.set("Ctrl+Alt+Pause");
    await hk.set("Ctrl+Alt+F11");
    expect(helper.made[0]!.stop).toHaveBeenCalled();
    expect(gs.registered.has("Control+Alt+F11")).toBe(true);
    hk.dispose();
    expect(gs.unregister).toHaveBeenCalledWith("Control+Alt+F11");
    expect(hk.status().active).toBe(false);
  });
});

describe("win32 hotkey helper protocol", () => {
  it("parses helper lines", () => {
    expect(parseHelperLine("registered 1")).toEqual({ kind: "registered", id: 1 });
    expect(parseHelperLine("failed 2 1409")).toEqual({ kind: "failed", id: 2, code: 1409 });
    expect(parseHelperLine("ready")).toEqual({ kind: "ready" });
    expect(parseHelperLine("hotkey 2")).toEqual({ kind: "hotkey", id: 2 });
    expect(parseHelperLine("garbage")).toBeUndefined();
  });

  const fakeChild = () => {
    const child = new EventEmitter() as EventEmitter & { stdout: PassThrough; stderr: PassThrough; kill: () => boolean };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn(() => true);
    return child;
  };

  it("resolves ok on ready and forwards hotkey lines, passing hidden-window spawn options", async () => {
    const child = fakeChild();
    const spawnFn = vi.fn(() => child as unknown as ChildProcess);
    const onHotkey = vi.fn();
    const helper = createWin32HotkeyHelper({ spawn: spawnFn, scriptPath: "C:/x/win-hotkey.ps1", parentPid: 42, bindings: [{ mods: 16387, vk: 19 }, { mods: 16387, vk: 3 }], onHotkey });
    const started = helper.start();
    child.stdout.write("registered 1\r\nregis");
    child.stdout.write("tered 2\r\nready\r\n");
    await expect(started).resolves.toEqual({ ok: true, registered: 2 });
    child.stdout.write("hotkey 2\r\n");
    await new Promise((r) => setImmediate(r));
    expect(onHotkey).toHaveBeenCalledOnce();
    const [cmd, args, opts] = spawnFn.mock.calls[0] as unknown as [string, string[], { shell: boolean; windowsHide: boolean }];
    expect(cmd).toBe("powershell.exe");
    expect(args).toEqual(expect.arrayContaining(["-File", "C:/x/win-hotkey.ps1", "-ParentPid", "42", "-Bindings", "16387:19,16387:3"]));
    expect(opts).toMatchObject({ shell: false, windowsHide: true });
    helper.stop();
    expect(child.kill).toHaveBeenCalled();
  });

  it("tells the shell when a running helper exits on its own", async () => {
    const child = fakeChild();
    const onExit = vi.fn();
    const helper = createWin32HotkeyHelper({ spawn: () => child as unknown as ChildProcess, scriptPath: "x", parentPid: 1, bindings: [{ mods: 1, vk: 19 }], onHotkey: () => {}, onExit });
    const started = helper.start();
    child.stdout.write("registered 1\nready\n");
    await expect(started).resolves.toMatchObject({ ok: true });
    child.emit("exit", 1);
    expect(onExit).toHaveBeenCalledWith("helper exited (1)");
    const again = fakeChild();
    const stopped = createWin32HotkeyHelper({ spawn: () => again as unknown as ChildProcess, scriptPath: "x", parentPid: 1, bindings: [{ mods: 1, vk: 19 }], onHotkey: () => {}, onExit });
    const s2 = stopped.start();
    again.stdout.write("registered 1\nready\n");
    await s2;
    stopped.stop();
    again.emit("exit", 1);
    expect(onExit).toHaveBeenCalledOnce();
  });

  it("explains a hotkey that another program holds", async () => {
    const child = fakeChild();
    const helper = createWin32HotkeyHelper({ spawn: () => child as unknown as ChildProcess, scriptPath: "x", parentPid: 1, bindings: [{ mods: 1, vk: 19 }], onHotkey: () => {} });
    const started = helper.start();
    child.stdout.write("failed 1 1409\nready\n");
    await expect(started).resolves.toEqual({ ok: false, reason: "already in use by another program", taken: true });
  });

  it("fails cleanly when PowerShell cannot start", async () => {
    const child = fakeChild();
    const helper = createWin32HotkeyHelper({ spawn: () => child as unknown as ChildProcess, scriptPath: "x", parentPid: 1, bindings: [{ mods: 1, vk: 19 }], onHotkey: () => {} });
    const started = helper.start();
    child.emit("error", new Error("ENOENT"));
    await expect(started).resolves.toEqual({ ok: false, reason: "cannot run PowerShell: ENOENT" });
  });

  it.runIf(process.platform === "win32")("registers a real hotkey through RegisterHotKey (Windows)", async () => {
    const script = fileURLToPath(new URL("../resources/win-hotkey.ps1", import.meta.url));
    const helper = createWin32HotkeyHelper({
      spawn,
      scriptPath: script,
      parentPid: process.pid,
      bindings: toWin32Bindings(parseHotkey("Ctrl+Alt+Shift+F23")!)!,
      onHotkey: () => {},
    });
    try {
      await expect(helper.start()).resolves.toEqual({ ok: true, registered: 1 });
    } finally {
      helper.stop();
    }
  }, 30_000);
});
