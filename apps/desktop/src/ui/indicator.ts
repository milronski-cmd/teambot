import type { BrowserWindowConstructorOptions, Rectangle } from "electron";
import type { Translate } from "../i18n.ts";
import type { PcControlState } from "../pc-control.ts";
import { dataUrl, indicatorPage, SHELL_ACTION } from "./html.ts";

export interface IndicatorWindowLike {
  loadURL(url: string): Promise<void>;
  showInactive(): void;
  hide(): void;
  isVisible(): boolean;
  isDestroyed(): boolean;
  destroy(): void;
  setAlwaysOnTop(flag: boolean, level?: "screen-saver"): void;
  setBounds(bounds: Partial<Rectangle>): void;
  webContents: {
    on(event: "will-navigate", listener: (e: { preventDefault(): void }, url: string) => void): unknown;
    setWindowOpenHandler(handler: () => { action: "deny" }): void;
  };
}

export interface IndicatorDeps {
  createWindow: (options: BrowserWindowConstructorOptions) => IndicatorWindowLike;
  workArea: () => Rectangle;
  t: Translate;
  lang: string;
  onStop: () => void;
  hotkeyLabel: () => string | undefined;
  agentName: (agentId: string | undefined) => string;
}

export interface PcControlIndicator {
  update(s: PcControlState): void;
  destroy(): void;
}

export const INDICATOR_SIZE = { width: 460, height: 40 } as const;

/**
 * Opaque (not transparent) and never focusable: it must not take focus from the window an agent is operating,
 * and a layered always-on-top window would cost compositor work on every frame.
 */
export const indicatorWindowOptions = (bounds: Rectangle): BrowserWindowConstructorOptions => ({
  ...bounds,
  show: false,
  frame: false,
  transparent: false,
  backgroundColor: "#b91c1c",
  resizable: false,
  minimizable: false,
  maximizable: false,
  fullscreenable: false,
  closable: false,
  skipTaskbar: true,
  focusable: false,
  alwaysOnTop: true,
  hasShadow: true,
  webPreferences: { javascript: false, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false, devTools: false },
});

export function indicatorBounds(workArea: Rectangle): Rectangle {
  return {
    x: Math.round(workArea.x + (workArea.width - INDICATOR_SIZE.width) / 2),
    y: workArea.y + 8,
    width: INDICATOR_SIZE.width,
    height: INDICATOR_SIZE.height,
  };
}

/** "Agent bedient je pc" bar with a Stop button, shown while an agent acts on the user's own screen. */
export function createPcControlIndicator(deps: IndicatorDeps): PcControlIndicator {
  let win: IndicatorWindowLike | undefined;
  let shown = "";

  const ensure = (): IndicatorWindowLike => {
    if (win && !win.isDestroyed()) return win;
    const w = deps.createWindow(indicatorWindowOptions(indicatorBounds(deps.workArea())));
    w.setAlwaysOnTop(true, "screen-saver");
    w.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    w.webContents.on("will-navigate", (e, url) => {
      e.preventDefault();
      if (url === SHELL_ACTION.stop) deps.onStop();
    });
    win = w;
    return w;
  };

  return {
    update(s) {
      if (!s.active) {
        shown = "";
        if (win && !win.isDestroyed() && win.isVisible()) win.hide();
        return;
      }
      const agent = deps.agentName(s.agentId);
      const text = deps.t(s.mode === "view" ? "indicator.view" : "indicator.operate", { agent });
      const hotkey = deps.hotkeyLabel();
      const html = indicatorPage({ text, stop: deps.t("indicator.stop"), lang: deps.lang, ...(hotkey ? { hint: deps.t("indicator.hint", { hotkey }) } : {}) });
      const w = ensure();
      if (html !== shown) {
        shown = html;
        void w.loadURL(dataUrl(html)).catch(() => {});
      }
      if (!w.isVisible()) {
        w.setBounds(indicatorBounds(deps.workArea()));
        w.showInactive();
      }
    },
    destroy() {
      if (win && !win.isDestroyed()) win.destroy();
      win = undefined;
      shown = "";
    },
  };
}
