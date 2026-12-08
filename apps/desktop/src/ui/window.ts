import type { BrowserWindowConstructorOptions } from "electron";
import type { EngineState } from "../engine/supervisor.ts";
import type { Translate } from "../i18n.ts";
import { dataUrl, placeholderPage, SHELL_ACTION } from "./html.ts";

export interface MainWindowLike {
  loadURL(url: string): Promise<void>;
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
  on(event: "close", listener: (e: { preventDefault(): void }) => void): unknown;
  once(event: "ready-to-show", listener: () => void): unknown;
  webContents: {
    on(event: "will-navigate", listener: (e: { preventDefault(): void }, url: string) => void): unknown;
    on(event: "did-navigate", listener: (e: unknown, url: string, httpResponseCode: number) => void): unknown;
    on(event: "did-fail-load", listener: (e: unknown, code: number, description: string, url: string, isMainFrame: boolean) => void): unknown;
    setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" }): void;
    getURL(): string;
  };
}

export interface MainWindowDeps {
  createWindow: (options: BrowserWindowConstructorOptions) => MainWindowLike;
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
}

export interface MainWindowController {
  show(): void;
  /** Shows the window at a dashboard path ("/approvals/apr_1") or same-origin URL; anything else just shows it. */
  open(link: string | undefined): void;
  hide(): void;
  isFocused(): boolean;
  setEngine(state: EngineState): void;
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

export const mainWindowOptions = (icon?: BrowserWindowConstructorOptions["icon"]): BrowserWindowConstructorOptions => ({
  width: 1280,
  height: 840,
  minWidth: 720,
  minHeight: 520,
  show: false,
  title: "TeamBot",
  autoHideMenuBar: true,
  backgroundColor: "#0b0b0c",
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

  const pageFor = (s: EngineState): string => {
    if (s.kind === "failed" || s.kind === "stopped") {
      const detail = s.kind === "failed" ? s.detail : (s.detail ?? deps.t("status.engine.stopped"));
      return placeholderPage({ title: deps.t("page.failed.title"), body: detail, action: { href: SHELL_ACTION.retry, label: deps.t("page.failed.retry") }, lang: deps.lang });
    }
    return placeholderPage({ title: deps.t("page.starting.title"), body: deps.t("page.starting.body"), lang: deps.lang });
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
    const w = deps.createWindow(mainWindowOptions(deps.icon));
    w.once("ready-to-show", () => w.show());
    w.on("close", (e) => {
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
        placeholder = placeholderPage({ title: deps.t("page.noDashboard.title"), body: deps.t("page.noDashboard.body"), lang: deps.lang });
        void w.loadURL(dataUrl(placeholder)).catch(() => {});
      }
    });
    w.webContents.on("did-fail-load", (_e, code, description, url, isMainFrame) => {
      if (!isMainFrame || code === -3 || !isSameOrigin(url, deps.baseUrl)) return;
      loaded = "placeholder";
      placeholder = placeholderPage({ title: deps.t("page.failed.title"), body: `${description} (${url})`, action: { href: SHELL_ACTION.retry, label: deps.t("page.failed.retry") }, lang: deps.lang });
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
    destroy() {
      if (win && !win.isDestroyed()) win.destroy();
      win = undefined;
    },
  };
}
