import type { BrowserWindowConstructorOptions, Rectangle } from "electron";
import type { EngineState } from "../engine/supervisor.ts";
import type { Translate } from "../i18n.ts";
import { engineFailureText } from "../status.ts";
import { dataUrl, placeholderPage, SHELL_ACTION, THEME_COLORS, type ShellTheme } from "./html.ts";

export interface MainWindowLike {
  loadURL(url: string): Promise<void>;
  getNormalBounds(): Rectangle;
  isMaximized(): boolean;
  maximize(): void;
  show(): void;
  hide(): void;
  focus(): void;
  restore(): void;
  isMinimized(): boolean;
  isVisible(): boolean;
  isFocused(): boolean;
  isDestroyed(): boolean;
  destroy(): void;
  setSkipTaskbar(skip: boolean): void;
  setBackgroundColor(color: string): void;
  on(event: "close", listener: (e: { preventDefault(): void }) => void): unknown;
  on(event: "resized" | "moved" | "maximize" | "unmaximize", listener: () => void): unknown;
  once(event: "ready-to-show", listener: () => void): unknown;
  webContents: {
    on(event: "will-navigate", listener: (e: { preventDefault(): void }, url: string) => void): unknown;
    on(event: "did-navigate", listener: (e: unknown, url: string, httpResponseCode: number) => void): unknown;
    on(event: "did-fail-load", listener: (e: unknown, code: number, description: string, url: string, isMainFrame: boolean) => void): unknown;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): void;
    getURL(): string;
  };
}

/** Remembered position and size of the dashboard window (desktop prefs). */
export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  maximized?: boolean;
}

export interface MainWindowDeps {
  createWindow: (options: BrowserWindowConstructorOptions) => MainWindowLike;
  /** Restored at the next start when the title bar is still on a screen (screen.getAllDisplays work areas). */
  bounds?: { load(): WindowBounds | undefined; save(b: WindowBounds): void; workAreas(): Rectangle[] };
  openExternal: (url: string) => void;
  /** Puts the local session cookie into the window's session before the dashboard loads. */
  prepareSession?: () => Promise<void>;
  baseUrl: string;
  t: Translate;
  lang: string;
  isQuitting: () => boolean;
  onRetry: () => void;
  /** First time the window is closed while the shell keeps running. */
  onHiddenToTray?: () => void;
  onHide?: () => void;
  icon?: BrowserWindowConstructorOptions["icon"];
  /** The dashboard's theme as the window opens (Settings.theme, "system" resolved by the OS); default light. */
  theme?: () => ShellTheme;
}

export interface MainWindowController {
  show(): void;
  /** Shows the window at a dashboard path ("/approvals/apr_1") or same-origin URL; anything else just shows it. */
  open(link: string | undefined): void;
  hide(): void;
  isFocused(): boolean;
  setEngine(state: EngineState): void;
  /** Language switch: shell pages (starting, failed) re-render with the new texts and lang attribute. */
  setLang(lang: string): void;
  /** Theme switch (Settings.theme or the OS): the window background and shell pages follow deps.theme() again. */
  refreshTheme(): void;
  destroy(): void;
}

export function isSameOrigin(url: string, baseUrl: string): boolean {
  try {
    return new URL(url).origin === new URL(baseUrl).origin;
  } catch {
    return false;
  }
}

/** Only web links leave the app (in the default browser); file:, javascript:, custom schemes never do. */
export function isExternalWebUrl(url: string): boolean {
  try {
    const p = new URL(url).protocol;
    return p === "https:" || p === "http:";
  } catch {
    return false;
  }
}

export const WINDOW_DEFAULT = { width: 1280, height: 840, minWidth: 720, minHeight: 520 } as const;

const intersection = (a: Rectangle, b: Rectangle): Rectangle => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return { x, y, width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x), height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y) };
};

/**
 * Saved bounds to reopen with, or undefined for the default (centred) size: the title bar must still be reachable
 * on one of the screens (a monitor may have been unplugged), and the size is kept within that screen.
 */
export function restoreBounds(saved: WindowBounds | undefined, workAreas: readonly Rectangle[]): WindowBounds | undefined {
  if (!saved) return undefined;
  const nums = [saved.x, saved.y, saved.width, saved.height];
  if (!nums.every((n) => typeof n === "number" && Number.isFinite(n))) return undefined;
  const titleBar = { x: saved.x, y: saved.y, width: saved.width, height: 32 };
  const area = workAreas.find((a) => {
    const i = intersection(titleBar, a);
    return i.width >= 120 && i.height >= 16;
  });
  if (!area) return undefined;
  const width = Math.round(Math.min(Math.max(saved.width, WINDOW_DEFAULT.minWidth), area.width));
  const height = Math.round(Math.min(Math.max(saved.height, WINDOW_DEFAULT.minHeight), area.height));
  const x = Math.round(Math.min(Math.max(saved.x, area.x - width + 120), area.x + area.width - 120));
  const y = Math.round(Math.min(Math.max(saved.y, area.y), area.y + area.height - 32));
  return { x, y, width, height, ...(saved.maximized ? { maximized: true } : {}) };
}

/** Resolves Settings.theme the way the dashboard does: "system" (or nothing saved yet) follows the OS. */
export const resolveTheme = (pref: "system" | "light" | "dark" | undefined, systemDark: boolean): ShellTheme =>
  pref === "light" || pref === "dark" ? pref : systemDark ? "dark" : "light";

export const mainWindowOptions = (icon?: BrowserWindowConstructorOptions["icon"], bounds?: WindowBounds, theme: ShellTheme = "light"): BrowserWindowConstructorOptions => ({
  ...WINDOW_DEFAULT,
  ...(bounds ? { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height } : {}),
  show: false,
  title: "TeamBot",
  autoHideMenuBar: true,
  backgroundColor: THEME_COLORS[theme].bg,
  ...(icon ? { icon } : {}),
  webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, spellcheck: true },
});

/** The dashboard window. Closing hides it (agents keep running); the shell only quits from the tray. */
export function createMainWindowController(deps: MainWindowDeps): MainWindowController {
  let win: MainWindowLike | undefined;
  let engine: EngineState = { kind: "idle" };
  let loaded: "dashboard" | "placeholder" | undefined;
  let placeholder = "";
  let hiddenOnce = false;
  let renderSeq = 0;
  /** renderSeq of a dashboard load that waits for prepareSession; open() hands its link to it. */
  let preparing: number | undefined;
  let pendingLink: string | undefined;
  let lang = deps.lang;
  const theme = (): ShellTheme => deps.theme?.() ?? "light";

  const pageFor = (s: EngineState): string => {
    if (s.kind === "failed" || s.kind === "stopped") {
      const detail = s.kind === "failed" ? engineFailureText(deps.t, s, { sentence: true }) : (s.detail ?? deps.t("status.engine.stopped"));
      return placeholderPage({ title: deps.t("page.failed.title"), body: detail, action: { href: SHELL_ACTION.retry, label: deps.t("page.failed.retry") }, lang, theme: theme() });
    }
    return placeholderPage({ title: deps.t("page.starting.title"), body: deps.t("page.starting.body"), lang, theme: theme() });
  };

  const saveBounds = (w: MainWindowLike) => {
    if (!deps.bounds || w.isDestroyed()) return;
    try {
      deps.bounds.save({ ...w.getNormalBounds(), maximized: w.isMaximized() });
    } catch {
      // bounds are a convenience
    }
  };

  const render = async () => {
    const w = win;
    if (!w || w.isDestroyed()) return;
    if (engine.kind === "running") {
      if (loaded === "dashboard") return;
      loaded = "dashboard";
      const mine = ++renderSeq;
      preparing = mine;
      try {
        await deps.prepareSession?.();
      } catch {
        // the dashboard can still bootstrap its own session over loopback
      }
      if (preparing === mine) preparing = undefined;
      if (mine !== renderSeq || win !== w || w.isDestroyed()) return;
      const url = pendingLink ?? `${deps.baseUrl}/`;
      pendingLink = undefined;
      await w.loadURL(url).catch(() => {});
      return;
    }
    const html = pageFor(engine);
    if (loaded === "placeholder" && html === placeholder) return;
    loaded = "placeholder";
    placeholder = html;
    renderSeq++;
    pendingLink = undefined;
    await w.loadURL(dataUrl(html)).catch(() => {});
  };

  const create = (): MainWindowLike => {
    const saved = deps.bounds ? restoreBounds(deps.bounds.load(), deps.bounds.workAreas()) : undefined;
    const w = deps.createWindow(mainWindowOptions(deps.icon, saved, theme()));
    if (saved?.maximized) w.maximize();
    w.once("ready-to-show", () => w.show());
    if (deps.bounds) for (const ev of ["resized", "moved", "maximize", "unmaximize"] as const) w.on(ev, () => saveBounds(w));
    w.on("close", (e) => {
      saveBounds(w);
      if (deps.isQuitting()) return;
      e.preventDefault();
      w.hide();
      w.setSkipTaskbar(true);
      deps.onHide?.();
      if (!hiddenOnce) {
        hiddenOnce = true;
        deps.onHiddenToTray?.();
      }
    });
    w.webContents.setWindowOpenHandler(({ url }) => {
      if (isExternalWebUrl(url) && !isSameOrigin(url, deps.baseUrl)) deps.openExternal(url);
      return { action: "deny" };
    });
    w.webContents.on("will-navigate", (e, url) => {
      if (url === SHELL_ACTION.retry) {
        e.preventDefault();
        deps.onRetry();
        return;
      }
      if (isSameOrigin(url, deps.baseUrl)) return;
      e.preventDefault();
      if (isExternalWebUrl(url)) deps.openExternal(url);
    });
    w.webContents.on("did-navigate", (_e, url, code) => {
      if (code === 404 && isSameOrigin(url, deps.baseUrl) && new URL(url).pathname === "/") {
        loaded = "placeholder";
        placeholder = placeholderPage({ title: deps.t("page.noDashboard.title"), body: deps.t("page.noDashboard.body"), lang, theme: theme() });
        void w.loadURL(dataUrl(placeholder)).catch(() => {});
      }
    });
    w.webContents.on("did-fail-load", (_e, code, description, url, isMainFrame) => {
      if (!isMainFrame || code === -3 || !isSameOrigin(url, deps.baseUrl)) return;
      loaded = "placeholder";
      placeholder = placeholderPage({ title: deps.t("page.failed.title"), body: `${description} (${url})`, action: { href: SHELL_ACTION.retry, label: deps.t("page.failed.retry") }, lang, theme: theme() });
      void w.loadURL(dataUrl(placeholder)).catch(() => {});
    });
    win = w;
    loaded = undefined;
    void render();
    return w;
  };

  return {
    show() {
      const w = win && !win.isDestroyed() ? win : create();
      w.setSkipTaskbar(false);
      if (w.isMinimized()) w.restore();
      w.show();
      w.focus();
    },
    open(link) {
      this.show();
      if (!link || engine.kind !== "running" || !win || win.isDestroyed()) return;
      const target = link.startsWith("/") && !link.startsWith("//") ? `${deps.baseUrl}${link}` : link;
      if (!isSameOrigin(target, deps.baseUrl)) return;
      if (preparing !== undefined) {
        pendingLink = target;
        return;
      }
      loaded = "dashboard";
      renderSeq++;
      void win.loadURL(target).catch(() => {});
    },
    hide() {
      if (win && !win.isDestroyed()) {
        win.hide();
        win.setSkipTaskbar(true);
      }
    },
    isFocused: () => !!win && !win.isDestroyed() && win.isVisible() && win.isFocused(),
    setEngine(state) {
      const wasRunning = engine.kind === "running";
      engine = state;
      if (wasRunning && state.kind !== "running") loaded = undefined;
      void render();
    },
    setLang(next) {
      if (next === lang) return;
      lang = next;
      if (loaded !== "placeholder") return;
      loaded = undefined;
      placeholder = "";
      void render();
    },
    refreshTheme() {
      if (!win || win.isDestroyed()) return;
      win.setBackgroundColor(THEME_COLORS[theme()].bg);
      if (loaded !== "placeholder") return;
      loaded = undefined;
      placeholder = "";
      void render();
    },
    destroy() {
      if (win && !win.isDestroyed()) {
        saveBounds(win);
        win.destroy();
      }
      win = undefined;
    },
  };
}
