import type { MenuItemConstructorOptions, NativeImage } from "electron";
import { hotkeyProblemText, type HotkeyStatus } from "../hotkey/index.ts";
import type { Translate } from "../i18n.ts";
import type { StatusView, TrayLevel } from "../status.ts";
import { trayIconPngs } from "./icons.ts";

export interface TrayLike {
  setImage(image: NativeImage): void;
  setToolTip(text: string): void;
  setContextMenu(menu: unknown): void;
  on(event: "click" | "double-click", listener: () => void): unknown;
  destroy(): void;
  isDestroyed(): boolean;
}

export interface TrayActions {
  open(): void;
  stopAll(): void;
  restartEngine(): void;
  openLogs(): void;
  quit(): void;
  setOpenAtLogin?(on: boolean): void;
}

export interface TrayDeps {
  createTray: (image: NativeImage) => TrayLike;
  buildMenu: (template: MenuItemConstructorOptions[]) => unknown;
  /** nativeImage.createFromBuffer */
  imageFromPng: (png: Buffer, scaleFactor: number) => NativeImage;
  addRepresentation?: (image: NativeImage, png: Buffer, scaleFactor: number) => void;
  t: Translate;
  actions: TrayActions;
  /** Undefined when a login item is not available (unpackaged dev run). */
  openAtLogin?: () => boolean | undefined;
}

export interface TrayController {
  update(view: StatusView, hotkey: HotkeyStatus): void;
  destroy(): void;
}

/** Windows truncates notification-area tooltips at 127 characters. */
export const TOOLTIP_MAX = 127;

export function trayTooltip(t: Translate, view: StatusView): string {
  const text = t("tray.tooltip", { status: view.line });
  return text.length > TOOLTIP_MAX ? `${text.slice(0, TOOLTIP_MAX - 1)}…` : text;
}

export function trayMenuTemplate(input: { t: Translate; view: StatusView; hotkey: HotkeyStatus; actions: TrayActions; openAtLogin: boolean | undefined }): MenuItemConstructorOptions[] {
  const { t, view, hotkey, actions } = input;
  const items: MenuItemConstructorOptions[] = [
    { label: view.line, enabled: false },
    { type: "separator" },
    { label: t("tray.open"), click: () => actions.open() },
    {
      label: hotkey.active ? t("tray.stopAll", { hotkey: hotkey.hotkey }) : t("tray.stopAllNoHotkey"),
      click: () => actions.stopAll(),
      enabled: view.engine.kind === "running",
    },
  ];
  if (!hotkey.active && hotkey.hotkey) {
    items.push({ label: t("tray.hotkeyUnavailable", { hotkey: hotkey.hotkey, reason: hotkeyProblemText(t, hotkey) }), enabled: false });
  }
  items.push({ type: "separator" });
  if (view.engine.kind === "failed" || view.engine.kind === "stopped" || view.ownEngine) {
    items.push({ label: t("tray.restartEngine"), click: () => actions.restartEngine() });
  }
  if (input.openAtLogin !== undefined && actions.setOpenAtLogin) {
    const set = actions.setOpenAtLogin;
    items.push({ label: t("tray.openAtLogin"), type: "checkbox", checked: input.openAtLogin, click: () => set(!input.openAtLogin) });
  }
  items.push({ label: t("tray.openLogs"), click: () => actions.openLogs() });
  items.push({ type: "separator" });
  items.push({ label: view.ownEngine ? t("tray.quitOwnEngine") : t("tray.quit"), click: () => actions.quit() });
  return items;
}

/** Notification-area icon: colour per level, status line, menu. Redraws only when something visible changed. */
export function createTrayController(deps: TrayDeps): TrayController {
  const images = new Map<TrayLevel, NativeImage>();
  const image = (level: TrayLevel) => {
    let img = images.get(level);
    if (!img) {
      const png = trayIconPngs(level);
      img = deps.imageFromPng(png.x1, 1);
      deps.addRepresentation?.(img, png.x2, 2);
      images.set(level, img);
    }
    return img;
  };
  let tray: TrayLike | undefined;
  let level: TrayLevel | undefined;
  let lastMenu = "";

  return {
    update(view, hotkey) {
      if (!tray || tray.isDestroyed()) {
        tray = deps.createTray(image(view.level));
        level = view.level;
        tray.on("click", () => deps.actions.open());
        tray.on("double-click", () => deps.actions.open());
      } else if (level !== view.level) {
        tray.setImage(image(view.level));
        level = view.level;
      }
      const openAtLogin = deps.openAtLogin?.();
      const key = JSON.stringify([view.line, view.engine.kind, view.ownEngine, hotkey, openAtLogin]);
      if (key === lastMenu) return;
      lastMenu = key;
      tray.setToolTip(trayTooltip(deps.t, view));
      tray.setContextMenu(deps.buildMenu(trayMenuTemplate({ t: deps.t, view, hotkey, actions: deps.actions, openAtLogin })));
    },
    destroy() {
      if (tray && !tray.isDestroyed()) tray.destroy();
      tray = undefined;
    },
  };
}
