import { inflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions, NativeImage } from "electron";
import {
  createMainWindowController, createPcControlIndicator, createPermissionPolicy, createTrayController, drawBadge, encodePng, escapeHtml, indicatorBounds,
  indicatorPage, indicatorText, indicatorWindowOptions, isExternalWebUrl, isSameOrigin, LEVEL_COLORS, mainWindowOptions, PC_FREE, placeholderPage, resolveTheme, restoreBounds,
  SHELL_ACTION, THEME_COLORS, trayMenuTemplate, trayTooltip,
  type HotkeyStatus, type ShellTheme, type StatusView, type TrayActions, type TrayExtras, type WindowBounds,
} from "../src/index.ts";
import { contrast, dashboardTokens, hex, hue, type Rgb } from "./colors.ts";
import { en, nl } from "./helpers.ts";

const view = (over: Partial<StatusView> = {}): StatusView => ({
  level: "idle", line: "Geen agent aan het werk", working: 0, waiting: 0, engine: { kind: "running", mode: "own" }, connected: true,
  pc: PC_FREE, ownEngine: true, ...over,
});
const extras = (over: Partial<TrayExtras> = {}): TrayExtras => ({ halted: false, openAtLogin: true, keepAwake: true, ...over });
const hotkeyOn: HotkeyStatus = { hotkey: "Ctrl+Alt+Pause", active: true, backend: "win32" };
const actions = (): TrayActions & Record<string, ReturnType<typeof vi.fn>> => ({
  open: vi.fn(), stopAll: vi.fn(), resumeAll: vi.fn(), stopPc: vi.fn(), restartEngine: vi.fn(), openLogs: vi.fn(), quit: vi.fn(), setOpenAtLogin: vi.fn(), setKeepAwake: vi.fn(),
});
const click = (items: MenuItemConstructorOptions[], label: string) => items.find((i) => i.label === label)!.click!({} as never, undefined, {} as never);

describe("tray", () => {
  it("menu shows the status, the kill switch, options, and quit that says it stops agents when the engine is ours", () => {
    const a = actions();
    const items = trayMenuTemplate({ t: nl, view: view(), hotkey: hotkeyOn, actions: a, extras: extras() });
    const labels = items.map((i) => i.label ?? i.type);
    expect(labels).toEqual([
      "Geen agent aan het werk", "separator", "Dashboard openen", "Alle agents stoppen", "separator",
      "Engine opnieuw starten", "Starten bij aanmelden", "Pc wakker houden als agents werken", "Logboekmap openen", "separator", "TeamBot afsluiten (agents stoppen)",
    ]);
    click(items, "Alle agents stoppen");
    expect(a.stopAll).toHaveBeenCalled();
    click(items, "Starten bij aanmelden");
    expect(a.setOpenAtLogin).toHaveBeenCalledWith(false);
    click(items, "Pc wakker houden als agents werken");
    expect(a.setKeepAwake).toHaveBeenCalledWith(false);
  });

  it("offers stopping PC control (with the hotkey) while an agent has the PC, and resume after a stop-all", () => {
    const a = actions();
    const pcView = view({ level: "pc-control", pc: { active: true, state: "in-use", agentId: "agt_a", queue: [] } });
    const items = trayMenuTemplate({ t: nl, view: pcView, hotkey: hotkeyOn, actions: a, extras: extras({ halted: true }) });
    expect(items.map((i) => i.label).slice(2, 6)).toEqual(["Dashboard openen", "Pc-bediening stoppen (Ctrl+Alt+Pause)", "Alle agents stoppen", "Agents weer laten werken"]);
    click(items, "Pc-bediening stoppen (Ctrl+Alt+Pause)");
    expect(a.stopPc).toHaveBeenCalledOnce();
    click(items, "Agents weer laten werken");
    expect(a.resumeAll).toHaveBeenCalledOnce();
  });

  it("says when the hotkey is not working and disables stop while the engine is down", () => {
    const items = trayMenuTemplate({
      t: nl, view: view({ engine: { kind: "failed", detail: "x" }, ownEngine: false }),
      hotkey: { hotkey: "Ctrl+Alt+Pause", active: false, backend: "win32", problem: "taken", reason: "already in use by another program" },
      actions: actions(), extras: extras({ openAtLogin: undefined }),
    });
    expect(items.find((i) => i.label === "Alle agents stoppen")?.enabled).toBe(false);
    expect(items.some((i) => i.label === "Stopsneltoets Ctrl+Alt+Pause werkt niet: een ander programma gebruikt deze toets al")).toBe(true);
    expect(items.some((i) => i.label === "Starten bij aanmelden")).toBe(false);
    expect(items.at(-1)!.label).toBe("TeamBot afsluiten");
  });

  it("tooltip fits the Windows limit", () => {
    expect(trayTooltip(nl, view({ line: "x".repeat(300) })).length).toBe(127);
  });

  it("redraws only on visible changes, swaps the icon per level, and rebuilds on refresh (language switch)", () => {
    const tray = { setImage: vi.fn(), setToolTip: vi.fn(), setContextMenu: vi.fn(), on: vi.fn(), destroy: vi.fn(), isDestroyed: () => false };
    const menus: MenuItemConstructorOptions[][] = [];
    let lang: "nl" | "en" = "nl";
    let halted = false;
    const ctl = createTrayController({
      createTray: () => tray,
      buildMenu: (t) => menus.push(t),
      imageFromPng: (png) => ({ png }) as unknown as NativeImage,
      t: (k, v) => (lang === "nl" ? nl(k, v) : en(k, v)),
      actions: actions(),
      extras: () => extras({ halted }),
    });
    ctl.update(view(), hotkeyOn);
    ctl.update(view(), hotkeyOn);
    expect(menus).toHaveLength(1);
    ctl.update(view({ level: "working", line: "1 agent aan het werk", working: 1 }), hotkeyOn);
    expect(tray.setImage).toHaveBeenCalledOnce();
    expect(menus).toHaveLength(2);
    lang = "en";
    ctl.refresh();
    expect(menus).toHaveLength(3);
    expect(menus[2]!.map((i) => i.label)).toContain("Open dashboard");
    halted = true;
    ctl.update(view({ level: "working", line: "1 agent aan het werk", working: 1 }), hotkeyOn);
    expect(menus).toHaveLength(4);
    expect(menus[3]!.map((i) => i.label)).toContain("Let agents work again");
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

  it("the shell's retry button keeps the accent colour: it is not inside the dimmed text", () => {
    const page = placeholderPage({ title: "De Engine draait niet", body: "Poort 1 is bezet", action: { href: SHELL_ACTION.retry, label: "Opnieuw proberen" }, lang: "nl" });
    expect(page).toContain(`<p>Poort 1 is bezet</p><div class="act"><a class="btn" href="${SHELL_ACTION.retry}">Opnieuw proberen</a></div>`);
    expect(page).toContain("background:#00706d;color:#fff");
  });

  it("long bar texts wrap to a second line instead of losing the end", () => {
    const page = indicatorPage({ text: "Sanne neemt je pc over zodra je even niets doet (+1 wacht)", stop: "Stop", hint: "Ctrl+Alt+Pause stopt dit", lang: "nl", tone: "waiting" });
    expect(page).toMatch(/\.text\{[^}]*-webkit-line-clamp:2/);
    expect(page).not.toMatch(/\.text\{[^}]*white-space:nowrap/);
  });

  it("counts the agents waiting behind the one at the PC in the right number", () => {
    const at = (queue: string[]) => indicatorText(nl, { active: true, state: "in-use", agentId: "agt_a", queue }, "Sanne");
    expect(at(["agt_a"])).toBe("Sanne bedient je pc");
    expect(at(["agt_a", "agt_b"])).toBe("Sanne bedient je pc (+1 wacht)");
    expect(at(["agt_a", "agt_b", "agt_c"])).toBe("Sanne bedient je pc (+2 wachten)");
    expect(indicatorText(en, { active: true, state: "in-use", agentId: "agt_a", queue: ["agt_a", "agt_b"] }, "Sanne")).toBe("Sanne is operating your PC (+1 waiting)");
  });

  it("waiting for the user to be idle is shown in amber with the queue; the language can switch", () => {
    let visible = false;
    const win = {
      loadURL: vi.fn(async (_url: string) => {}), showInactive: vi.fn(() => void (visible = true)), hide: vi.fn(), isVisible: () => visible, isDestroyed: () => false,
      destroy: vi.fn(), setAlwaysOnTop: vi.fn(), setBounds: vi.fn(), webContents: { on: vi.fn(), setWindowOpenHandler: vi.fn() },
    };
    let lang: "nl" | "en" = "nl";
    const ind = createPcControlIndicator({
      createWindow: () => win, workArea: () => ({ x: 0, y: 0, width: 1000, height: 800 }), t: (k, v) => (lang === "nl" ? nl(k, v) : en(k, v)), lang: "nl",
      onStop: vi.fn(), hotkeyLabel: () => undefined, agentName: () => "Sanne",
    });
    ind.update({ active: true, state: "waiting-for-idle", agentId: "agt_a", queue: ["agt_a", "agt_b", "agt_c"] });
    const page = decodeURIComponent(win.loadURL.mock.calls[0]![0] as string);
    expect(page).toContain("Sanne neemt je pc over zodra je even niets doet (+2 wachten)");
    expect(page).toContain("background:#a05600");
    expect(page).not.toContain("stopt dit");
    lang = "en";
    ind.setLang("en");
    const again = decodeURIComponent(win.loadURL.mock.calls[1]![0] as string);
    expect(again).toContain(`lang="en"`);
    expect(again).toContain("Sanne takes over your PC as soon as you are idle (+2 waiting)");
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
    ind.update({ active: true, state: "in-use", agentId: "agt_a", queue: [] });
    expect(win.showInactive).toHaveBeenCalledOnce();
    expect(decodeURIComponent(win.loadURL.mock.calls[0]![0] as string)).toContain("Sanne bedient je pc");
    expect(decodeURIComponent(win.loadURL.mock.calls[0]![0] as string)).toContain("Ctrl+Alt+Pause stopt dit");
    ind.update({ active: true, state: "in-use", agentId: "agt_a", queue: [] });
    expect(win.loadURL).toHaveBeenCalledOnce();
    const e = { preventDefault: vi.fn() };
    navigate!(e, "https://example.com/");
    expect(e.preventDefault).toHaveBeenCalled();
    expect(onStop).not.toHaveBeenCalled();
    navigate!(e, SHELL_ACTION.stop);
    expect(onStop).toHaveBeenCalledOnce();
    ind.update(PC_FREE);
    expect(win.hide).toHaveBeenCalled();
  });
});

describe("main window", () => {
  it("only the engine origin stays in the window; web links go to the browser", () => {
    expect(isSameOrigin("http://127.0.0.1:4848/agents", "http://127.0.0.1:4848")).toBe(true);
    expect(isSameOrigin("http://127.0.0.1:8791/", "http://127.0.0.1:4848")).toBe(false);
    expect(isExternalWebUrl("https://github.com")).toBe(true);
    expect(isExternalWebUrl("file:///C:/Windows")).toBe(false);
    expect(isExternalWebUrl("javascript:alert(1)")).toBe(false);
  });

  const fakeWin = () => {
    const handlers: Record<string, (...a: never[]) => void> = {};
    const w = {
      handlers,
      bounds: { x: 10, y: 20, width: 1000, height: 700 },
      maximized: false,
      getNormalBounds() {
        return this.bounds;
      },
      isMaximized() {
        return this.maximized;
      },
      maximize: vi.fn(),
      loadURL: vi.fn(async (_url: string) => {}),
      show: vi.fn(), hide: vi.fn(), focus: vi.fn(), restore: vi.fn(), destroy: vi.fn(), setSkipTaskbar: vi.fn(), setBackgroundColor: vi.fn(),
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
      createWindow: () => w as never, openExternal: vi.fn(), baseUrl: "http://127.0.0.1:4848", t: nl, lang: "nl",
      isQuitting: () => false, onRetry: vi.fn(),
      prepareSession: () => new Promise<void>((r) => (release = () => (order.push("cookie"), r()))),
    });
    w.loadURL.mockImplementation(async (url: string) => void order.push(url));
    ctl.setEngine({ kind: "running", mode: "own" });
    ctl.open("/approvals/apr_1");
    release();
    await vi.waitFor(() => expect(order).toEqual(["cookie", "http://127.0.0.1:4848/approvals/apr_1"]));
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
      createWindow: () => w as never, openExternal, baseUrl: "http://127.0.0.1:4848", t: nl, lang: "nl",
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

    ctl.setEngine({ kind: "failed", detail: "poort 4848 bezet" });
    await vi.waitFor(() => expect(decodeURIComponent(w.loadURL.mock.calls.at(-1)![0] as string)).toContain("poort 4848 bezet"));
    const nav = w.handlers["will-navigate"] as unknown as (e: { preventDefault(): void }, url: string) => void;
    nav({ preventDefault: vi.fn() }, SHELL_ACTION.retry);
    expect(onRetry).toHaveBeenCalledOnce();
    nav({ preventDefault: vi.fn() }, "https://example.com/docs");
    expect(openExternal).toHaveBeenCalledWith("https://example.com/docs");

    ctl.setEngine({ kind: "running", mode: "own" });
    await vi.waitFor(() => expect(w.loadURL).toHaveBeenLastCalledWith("http://127.0.0.1:4848/"));
    ctl.open("/approvals/apr_1");
    expect(w.loadURL).toHaveBeenLastCalledWith("http://127.0.0.1:4848/approvals/apr_1");
    ctl.open("https://evil.example/");
    expect(w.loadURL).toHaveBeenLastCalledWith("http://127.0.0.1:4848/approvals/apr_1");
  });
});

describe("dashboard colours in the shell", () => {
  const light = dashboardTokens("light");
  const dark = dashboardTokens("dark");
  /** Windows 11 taskbar in dark and in light mode (without the Mica tint). */
  const TASKBAR: Record<"dark" | "light", Rgb> = { dark: [32, 32, 32], light: [243, 243, 243] };

  it("the window and the shell's own pages paint the dashboard's background, ink and accent of the theme", () => {
    for (const [theme, tokens] of [["light", light], ["dark", dark]] as const) {
      expect(THEME_COLORS[theme]).toMatchObject({ bg: hex(tokens.bg!), ink: hex(tokens.ink!), accent: hex(tokens.accent!), accentInk: hex(tokens["accent-ink"]!) });
      expect(mainWindowOptions(undefined, undefined, theme).backgroundColor).toBe(THEME_COLORS[theme].bg);
      const page = placeholderPage({ title: "TeamBot", body: "…", lang: "nl", theme });
      expect(page).toContain(`color-scheme:${theme}`);
      expect(page).toContain(`background:${THEME_COLORS[theme].bg}`);
    }
    expect(resolveTheme("dark", false)).toBe("dark");
    expect(resolveTheme("light", true)).toBe("light");
    expect(resolveTheme("system", true)).toBe("dark");
    expect(resolveTheme(undefined, false)).toBe("light");
  });

  it("tray badges use the dashboard tokens; idle and working are lighter so a 16 px badge shows on both taskbars", () => {
    expect(LEVEL_COLORS.off).toEqual(light.field);
    expect(LEVEL_COLORS["needs-you"]).toEqual(light.warning);
    expect(LEVEL_COLORS["pc-control"]).toEqual(light.danger);
    expect(LEVEL_COLORS.error).toEqual(light["danger-text"]);
    for (const [level, token] of [["idle", "success"], ["working", "accent"]] as const) {
      expect(Math.abs(hue(LEVEL_COLORS[level]) - hue(light[token]!))).toBeLessThan(6);
      expect(contrast(LEVEL_COLORS[level], TASKBAR.dark)).toBeGreaterThanOrEqual(3);
      expect(contrast(LEVEL_COLORS[level], TASKBAR.light)).toBeGreaterThanOrEqual(3);
    }
    expect(contrast(light.accent!, TASKBAR.dark)).toBeLessThan(3);
  });

  it("opens in the dashboard's theme and follows a switch: background and shell page together", async () => {
    const w = {
      loadURL: vi.fn(async (_url: string) => {}), getNormalBounds: () => ({ x: 0, y: 0, width: 1, height: 1 }), isMaximized: () => false, maximize: vi.fn(),
      show: vi.fn(), hide: vi.fn(), focus: vi.fn(), restore: vi.fn(), destroy: vi.fn(), setSkipTaskbar: vi.fn(), setBackgroundColor: vi.fn(),
      isMinimized: () => false, isVisible: () => true, isFocused: () => true, isDestroyed: () => false, on: vi.fn(), once: vi.fn(),
      webContents: { on: vi.fn(), setWindowOpenHandler: vi.fn(), getURL: () => "" },
    };
    let theme: ShellTheme = "dark";
    let options: Record<string, unknown> | undefined;
    const ctl = createMainWindowController({
      createWindow: (o) => ((options = o as Record<string, unknown>), w as never), openExternal: vi.fn(), baseUrl: "http://127.0.0.1:4848",
      t: nl, lang: "nl", isQuitting: () => false, onRetry: vi.fn(), theme: () => theme,
    });
    const lastPage = () => decodeURIComponent(w.loadURL.mock.calls.at(-1)?.[0] ?? "");
    ctl.show();
    expect(options?.["backgroundColor"]).toBe(THEME_COLORS.dark.bg);
    await vi.waitFor(() => expect(lastPage()).toContain(`background:${THEME_COLORS.dark.bg}`));
    theme = "light";
    ctl.refreshTheme();
    expect(w.setBackgroundColor).toHaveBeenCalledWith(THEME_COLORS.light.bg);
    await vi.waitFor(() => expect(lastPage()).toContain(`background:${THEME_COLORS.light.bg}`));
  });
});

describe("main window memory and language", () => {
  const displays = [{ x: 0, y: 0, width: 1920, height: 1040 }, { x: 1920, y: 0, width: 1280, height: 1000 }];

  it("restores bounds that are still on a screen; an unplugged monitor gives the default", () => {
    expect(restoreBounds({ x: 2000, y: 50, width: 900, height: 700 }, displays)).toEqual({ x: 2000, y: 50, width: 900, height: 700 });
    expect(restoreBounds({ x: 3400, y: 50, width: 900, height: 700 }, displays)).toBeUndefined();
    expect(restoreBounds({ x: 100, y: 100, width: 300, height: 200, maximized: true }, displays)).toEqual({ x: 100, y: 100, width: 720, height: 520, maximized: true });
    expect(restoreBounds({ x: 0, y: 0, width: 5000, height: 3000 }, displays)).toEqual({ x: 0, y: 0, width: 1920, height: 1040 });
    expect(restoreBounds({ x: Number.NaN, y: 0, width: 1, height: 1 }, displays)).toBeUndefined();
    expect(restoreBounds(undefined, displays)).toBeUndefined();
  });

  it("opens where it was left, saves after moves and on hide, and re-renders shell pages in the new language", async () => {
    const handlers: Record<string, (...a: never[]) => void> = {};
    let options: Record<string, unknown> | undefined;
    const saved: WindowBounds[] = [];
    const w = {
      loadURL: vi.fn(async (_url: string) => {}),
      getNormalBounds: () => ({ x: 300, y: 200, width: 1100, height: 760 }), isMaximized: () => true, maximize: vi.fn(),
      show: vi.fn(), hide: vi.fn(), focus: vi.fn(), restore: vi.fn(), destroy: vi.fn(), setSkipTaskbar: vi.fn(),
      isMinimized: () => false, isVisible: () => true, isFocused: () => true, isDestroyed: () => false,
      on: (ev: string, l: (...a: never[]) => void) => void (handlers[ev] = l),
      once: vi.fn(),
      webContents: { on: vi.fn(), setWindowOpenHandler: vi.fn(), getURL: () => "" },
    };
    let lang: "nl" | "en" = "nl";
    const ctl = createMainWindowController({
      createWindow: (o) => ((options = o as Record<string, unknown>), w as never), openExternal: vi.fn(), baseUrl: "http://127.0.0.1:4848",
      t: (k, v) => (lang === "nl" ? nl(k, v) : en(k, v)), lang: "nl", isQuitting: () => false, onRetry: vi.fn(),
      bounds: { load: () => ({ x: 2000, y: 40, width: 1000, height: 800, maximized: true }), save: (b) => void saved.push(b), workAreas: () => displays },
    });
    ctl.show();
    expect(options).toMatchObject({ x: 2000, y: 40, width: 1000, height: 800 });
    expect(w.maximize).toHaveBeenCalledOnce();
    (handlers["moved"] as unknown as () => void)();
    expect(saved.at(-1)).toEqual({ x: 300, y: 200, width: 1100, height: 760, maximized: true });
    (handlers["close"] as unknown as (e: { preventDefault(): void }) => void)({ preventDefault: vi.fn() });
    expect(saved).toHaveLength(2);

    await vi.waitFor(() => expect(decodeURIComponent(w.loadURL.mock.calls.at(-1)![0] as string)).toContain("TeamBot start…"));
    lang = "en";
    ctl.setLang("en");
    await vi.waitFor(() => expect(decodeURIComponent(w.loadURL.mock.calls.at(-1)![0] as string)).toContain(`lang="en"`));
    expect(decodeURIComponent(w.loadURL.mock.calls.at(-1)![0] as string)).toContain("TeamBot is starting…");
  });

  it("a refused start reads as a sentence in the window", async () => {
    const w = {
      loadURL: vi.fn(async (_url: string) => {}), getNormalBounds: () => ({ x: 0, y: 0, width: 1, height: 1 }), isMaximized: () => false, maximize: vi.fn(),
      show: vi.fn(), hide: vi.fn(), focus: vi.fn(), restore: vi.fn(), destroy: vi.fn(), setSkipTaskbar: vi.fn(),
      isMinimized: () => false, isVisible: () => true, isFocused: () => true, isDestroyed: () => false, on: vi.fn(), once: vi.fn(),
      webContents: { on: vi.fn(), setWindowOpenHandler: vi.fn(), getURL: () => "" },
    };
    const ctl = createMainWindowController({ createWindow: () => w as never, openExternal: vi.fn(), baseUrl: "http://127.0.0.1:4848", t: nl, lang: "nl", isQuitting: () => false, onRetry: vi.fn() });
    ctl.show();
    ctl.setEngine({ kind: "failed", detail: "engine refused to start: port-in-use (port 4848)", reason: "port-in-use", port: 4848 });
    await vi.waitFor(() => expect(decodeURIComponent(w.loadURL.mock.calls.at(-1)![0] as string)).toContain("Poort 4848 is al in gebruik door een ander programma"));
  });
});

describe("permissions", () => {
  it("grants only clipboard writing and fullscreen, only to the engine's origin, for requests and checks alike", () => {
    const policy = createPermissionPolicy({ baseUrl: "http://127.0.0.1:4848" });
    expect(policy.request("clipboard-sanitized-write", "http://127.0.0.1:4848/agents")).toBe(true);
    expect(policy.check("fullscreen", "http://127.0.0.1:4848")).toBe(true);
    expect(policy.request("media", "http://127.0.0.1:4848/")).toBe(false);
    expect(policy.check("geolocation", "http://127.0.0.1:4848")).toBe(false);
    expect(policy.check("clipboard-sanitized-write", "https://evil.example")).toBe(false);
    expect(policy.check("fullscreen", "null")).toBe(false);
    expect(policy.request("fullscreen", undefined)).toBe(false);
  });
});
