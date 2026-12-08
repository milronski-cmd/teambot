import { inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions, NativeImage } from "electron";
import {
  createMainWindowController, createPcControlIndicator, createTrayController, drawBadge, encodePng, escapeHtml, indicatorBounds,
  indicatorPage, indicatorWindowOptions, isExternalWebUrl, isSameOrigin, SHELL_ACTION, trayMenuTemplate, trayTooltip,
  type HotkeyStatus, type StatusView, type TrayActions,
} from "../src/index.ts";
import { nl } from "./helpers.ts";

const view = (over: Partial<StatusView> = {}): StatusView => ({
  level: "idle", line: "Geen agent aan het werk", working: 0, waiting: 0, engine: { kind: "running", mode: "own" }, connected: true,
  pc: { active: false }, ownEngine: true, ...over,
});
const hotkeyOn: HotkeyStatus = { hotkey: "Ctrl+Alt+Pause", active: true, backend: "win32" };
const actions = (): TrayActions & Record<string, ReturnType<typeof vi.fn>> => ({
  open: vi.fn(), stopAll: vi.fn(), restartEngine: vi.fn(), openLogs: vi.fn(), quit: vi.fn(), setOpenAtLogin: vi.fn(),
});

describe("tray", () => {
  it("menu shows the status, stop with hotkey, and quit that says it stops agents when the engine is ours", () => {
    const a = actions();
    const items = trayMenuTemplate({ t: nl, view: view(), hotkey: hotkeyOn, actions: a, openAtLogin: true });
    const labels = items.map((i) => i.label ?? i.type);
    expect(labels).toEqual([
      "Geen agent aan het werk", "separator", "Dashboard openen", "Alle agents stoppen (Ctrl+Alt+Pause)", "separator",
      "Engine opnieuw starten", "Starten bij aanmelden", "Logboekmap openen", "separator", "TeamBot afsluiten (agents stoppen)",
    ]);
    items.find((i) => i.label?.startsWith("Alle agents"))!.click!({} as never, undefined, {} as never);
    expect(a.stopAll).toHaveBeenCalled();
    items.find((i) => i.label === "Starten bij aanmelden")!.click!({} as never, undefined, {} as never);
    expect(a.setOpenAtLogin).toHaveBeenCalledWith(false);
  });

  it("says when the hotkey is not working and disables stop while the engine is down", () => {
    const items = trayMenuTemplate({
      t: nl, view: view({ engine: { kind: "failed", detail: "x" }, ownEngine: false }),
      hotkey: { hotkey: "Ctrl+Alt+Pause", active: false, backend: "win32", problem: "taken", reason: "already in use by another program" },
      actions: actions(), openAtLogin: undefined,
    });
    expect(items.find((i) => i.label === "Alle agents stoppen")?.enabled).toBe(false);
    expect(items.some((i) => i.label === "Stopsneltoets Ctrl+Alt+Pause werkt niet: een ander programma gebruikt deze toets al")).toBe(true);
    expect(items.some((i) => i.label === "Starten bij aanmelden")).toBe(false);
    expect(items.at(-1)!.label).toBe("TeamBot afsluiten");
  });

  it("tooltip fits the Windows limit", () => {
    expect(trayTooltip(nl, view({ line: "x".repeat(300) })).length).toBe(127);
  });

  it("redraws only on visible changes and swaps the icon per level", () => {
    const tray = { setImage: vi.fn(), setToolTip: vi.fn(), setContextMenu: vi.fn(), on: vi.fn(), destroy: vi.fn(), isDestroyed: () => false };
    const menus: MenuItemConstructorOptions[][] = [];
    const ctl = createTrayController({
      createTray: () => tray,
      buildMenu: (t) => menus.push(t),
      imageFromPng: (png) => ({ png }) as unknown as NativeImage,
      t: nl,
      actions: actions(),
    });
    ctl.update(view(), hotkeyOn);
    ctl.update(view(), hotkeyOn);
    expect(menus).toHaveLength(1);
    ctl.update(view({ level: "working", line: "1 agent(s) aan het werk", working: 1 }), hotkeyOn);
    expect(tray.setImage).toHaveBeenCalledOnce();
    expect(menus).toHaveLength(2);
  });
});

describe("icons", () => {
  it("encodes a valid RGBA PNG", () => {
    const rgba = drawBadge(16, [220, 38, 38], { innerDot: true });
    const png = encodePng(rgba, 16, 16);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(png.readUInt32BE(16)).toBe(16);
    expect(png.readUInt32BE(20)).toBe(16);
    const idatLen = png.readUInt32BE(33);
    expect(png.subarray(37, 41).toString("ascii")).toBe("IDAT");
    expect(inflateSync(png.subarray(41, 41 + idatLen)).length).toBe((16 * 4 + 1) * 16);
    expect(rgba[3]).toBe(0);
    expect(rgba[(8 * 16 + 8) * 4]).toBe(255);
  });
});

describe("indicator", () => {
  it("escapes the agent name and keeps scripts out of the page", () => {
    const html = indicatorPage({ text: `<img src=x onerror="alert(1)">`, stop: "Stop", lang: "nl" });
    expect(html).not.toContain("<img");
    expect(html).toContain("default-src 'none'");
    expect(html).toContain(`href="${SHELL_ACTION.stop}"`);
    expect(escapeHtml(`"'&`)).toBe("&quot;&#39;&amp;");
  });

  it("window is opaque, unfocusable, script-free and centred at the top", () => {
    const o = indicatorWindowOptions(indicatorBounds({ x: 0, y: 0, width: 1920, height: 1040 }));
    expect(o).toMatchObject({ x: 730, y: 8, width: 460, height: 40, transparent: false, focusable: false, alwaysOnTop: true, skipTaskbar: true });
    expect(o.webPreferences).toMatchObject({ javascript: false, sandbox: true, nodeIntegration: false });
  });

  it("shows without taking focus, hides when control ends, and Stop calls onStop", async () => {
    let navigate: ((e: { preventDefault(): void }, url: string) => void) | undefined;
    let visible = false;
    const win = {
      loadURL: vi.fn(async (_url: string) => {}),
      showInactive: vi.fn(() => void (visible = true)),
      hide: vi.fn(() => void (visible = false)),
      isVisible: () => visible,
      isDestroyed: () => false,
      destroy: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      setBounds: vi.fn(),
      webContents: { on: (_: "will-navigate", l: typeof navigate) => (navigate = l), setWindowOpenHandler: vi.fn() },
    };
    const onStop = vi.fn();
    const ind = createPcControlIndicator({
      createWindow: () => win, workArea: () => ({ x: 0, y: 0, width: 1000, height: 800 }), t: nl, lang: "nl", onStop,
      hotkeyLabel: () => "Ctrl+Alt+Pause", agentName: () => "Sanne",
    });
    ind.update({ active: true, agentId: "agt_a", mode: "operate" });
    expect(win.showInactive).toHaveBeenCalledOnce();
    expect(decodeURIComponent(win.loadURL.mock.calls[0]![0] as string)).toContain("Sanne bedient je pc");
    ind.update({ active: true, agentId: "agt_a", mode: "operate" });
    expect(win.loadURL).toHaveBeenCalledOnce();
    const e = { preventDefault: vi.fn() };
    navigate!(e, "https://example.com/");
    expect(e.preventDefault).toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();
    navigate!(e, SHELL_ACTION.stop);
    expect(onStop).toHaveBeenCalledOnce();
    ind.update({ active: false });
    expect(win.hide).toHaveBeenCalled();
  });
});

describe("main window", () => {
  it("only the engine origin stays in the window; web links go to the browser", () => {
    expect(isSameOrigin("http://127.0.0.1:8790/agents", "http://127.0.0.1:8790")).toBe(true);
    expect(isSameOrigin("http://127.0.0.1:8791/", "http://127.0.0.1:8790")).toBe(false);
    expect(isExternalWebUrl("https://github.com")).toBe(true);
    expect(isExternalWebUrl("file:///C:/Windows")).toBe(false);
    expect(isExternalWebUrl("javascript:alert(1)")).toBe(false);
  });

  const fakeWin = () => {
    const handlers: Record<string, (...a: never[]) => void> = {};
    const w = {
      handlers,
      loadURL: vi.fn(async (_url: string) => {}),
      show: vi.fn(), hide: vi.fn(), focus: vi.fn(), restore: vi.fn(), destroy: vi.fn(), setSkipTaskbar: vi.fn(),
      isMinimized: () => false, isVisible: () => true, isFocused: () => true, isDestroyed: () => false,
      on: (ev: string, l: (...a: never[]) => void) => void (handlers[`win:${ev}`] = l),
      once: (ev: string, l: (...a: never[]) => void) => void (handlers[`win:${ev}`] = l),
      webContents: {
        on: (ev: string, l: (...a: never[]) => void) => void (handlers[ev] = l),
        setWindowOpenHandler: (h: (d: { url: string }) => { action: "deny" }) => void (handlers["open"] = h as never),
        getURL: () => "",
      },
    };
    return w;
  };

  it("a toast clicked before the window ever opened loads its link, after the session cookie is set", async () => {
    const w = fakeWin();
    const order: string[] = [];
    let release: () => void = () => {};
    const ctl = createMainWindowController({
      createWindow: () => w as never, openExternal: vi.fn(), baseUrl: "http://127.0.0.1:8790", t: nl, lang: "nl",
      isQuitting: () => false, onRetry: vi.fn(),
      prepareSession: () => new Promise<void>((r) => (release = () => (order.push("cookie"), r()))),
    });
    w.loadURL.mockImplementation(async (url: string) => void order.push(url));
    ctl.setEngine({ kind: "running", mode: "own" });
    ctl.open("/approvals/apr_1");
    release();
    await vi.waitFor(() => expect(order).toEqual(["cookie", "http://127.0.0.1:8790/approvals/apr_1"]));
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toHaveLength(2);
  });

  it("closing hides to the tray (once a hint), quitting really closes; failed engine shows retry", async () => {
    const w = fakeWin();
    let quitting = false;
    const onHiddenToTray = vi.fn();
    const onRetry = vi.fn();
    const openExternal = vi.fn();
    const ctl = createMainWindowController({
      createWindow: () => w as never, openExternal, baseUrl: "http://127.0.0.1:8790", t: nl, lang: "nl",
      isQuitting: () => quitting, onRetry, onHiddenToTray,
    });
    ctl.show();
    await vi.waitFor(() => expect(w.loadURL).toHaveBeenCalled());
    expect(decodeURIComponent(w.loadURL.mock.calls[0]![0] as string)).toContain("TeamBot start…");
    const close = w.handlers["win:close"] as unknown as (e: { preventDefault(): void }) => void;
    const e = { preventDefault: vi.fn() };
    close(e);
    close(e);
    expect(e.preventDefault).toHaveBeenCalledTimes(2);
    expect(onHiddenToTray).toHaveBeenCalledOnce();
    quitting = true;
    const e2 = { preventDefault: vi.fn() };
    close(e2);
    expect(e2.preventDefault).not.toHaveBeenCalled();

    ctl.setEngine({ kind: "failed", detail: "poort 8790 bezet" });
    await vi.waitFor(() => expect(decodeURIComponent(w.loadURL.mock.calls.at(-1)![0] as string)).toContain("poort 8790 bezet"));
    const nav = w.handlers["will-navigate"] as unknown as (e: { preventDefault(): void }, url: string) => void;
    nav({ preventDefault: vi.fn() }, SHELL_ACTION.retry);
    expect(onRetry).toHaveBeenCalledOnce();
    nav({ preventDefault: vi.fn() }, "https://example.com/docs");
    expect(openExternal).toHaveBeenCalledWith("https://example.com/docs");

    ctl.setEngine({ kind: "running", mode: "own" });
    await vi.waitFor(() => expect(w.loadURL).toHaveBeenLastCalledWith("http://127.0.0.1:8790/"));
    ctl.open("/approvals/apr_1");
    expect(w.loadURL).toHaveBeenLastCalledWith("http://127.0.0.1:8790/approvals/apr_1");
    ctl.open("https://evil.example/");
    expect(w.loadURL).toHaveBeenLastCalledWith("http://127.0.0.1:8790/approvals/apr_1");
  });
});
