export type Modifier = "ctrl" | "alt" | "shift" | "super";

export interface Hotkey {
  modifiers: Modifier[];
  /** Canonical key name: "Pause", "F12", "A", "1", "Escape", ... */
  key: string;
}

const MODIFIERS: Record<string, Modifier> = {
  ctrl: "ctrl", control: "ctrl", cmdorctrl: "ctrl", commandorcontrol: "ctrl",
  alt: "alt", option: "alt", altgr: "alt",
  shift: "shift",
  super: "super", win: "super", meta: "super", cmd: "super", command: "super",
};

const KEY_ALIASES: Record<string, string> = {
  pause: "Pause", break: "Pause", cancel: "Pause",
  esc: "Escape", escape: "Escape", return: "Enter", enter: "Enter", space: "Space", tab: "Tab",
  insert: "Insert", ins: "Insert", delete: "Delete", del: "Delete", home: "Home", end: "End",
  pageup: "PageUp", pagedown: "PageDown", up: "Up", down: "Down", left: "Left", right: "Right",
  scrolllock: "Scrolllock", printscreen: "PrintScreen", backspace: "Backspace",
};

const ORDER: Modifier[] = ["ctrl", "alt", "shift", "super"];

/** Parses "Ctrl+Alt+Pause"-style strings (the Settings.pcAccessHotkey format). Undefined when malformed. */
export function parseHotkey(text: string): Hotkey | undefined {
  const parts = text.split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return undefined;
  const mods = new Set<Modifier>();
  for (const p of parts.slice(0, -1)) {
    const m = MODIFIERS[p.toLowerCase()];
    if (!m) return undefined;
    mods.add(m);
  }
  const raw = parts.at(-1)!;
  const lower = raw.toLowerCase();
  let key: string | undefined = KEY_ALIASES[lower];
  if (!key && /^f([1-9]|1\d|2[0-4])$/.test(lower)) key = raw.toUpperCase();
  if (!key && /^[a-z0-9]$/.test(lower)) key = raw.toUpperCase();
  if (!key || MODIFIERS[lower]) return undefined;
  return { modifiers: ORDER.filter((m) => mods.has(m)), key };
}

export function formatHotkey(h: Hotkey): string {
  const names: Record<Modifier, string> = { ctrl: "Ctrl", alt: "Alt", shift: "Shift", super: "Win" };
  return [...h.modifiers.map((m) => names[m]), h.key].join("+");
}

/** Keys Electron's accelerator parser rejects ("conversion failure"); those need the Win32 helper. */
const NOT_IN_ELECTRON: ReadonlySet<string> = new Set(["Pause"]);

export function toElectronAccelerator(h: Hotkey): string | undefined {
  if (NOT_IN_ELECTRON.has(h.key)) return undefined;
  const names: Record<Modifier, string> = { ctrl: "Control", alt: "Alt", shift: "Shift", super: "Super" };
  return [...h.modifiers.map((m) => names[m]), h.key].join("+");
}

export const MOD_ALT = 0x1;
export const MOD_CONTROL = 0x2;
export const MOD_SHIFT = 0x4;
export const MOD_WIN = 0x8;
export const MOD_NOREPEAT = 0x4000;
export const VK_CANCEL = 0x03;
export const VK_PAUSE = 0x13;

const VK: Record<string, number> = {
  Pause: VK_PAUSE, Escape: 0x1b, Enter: 0x0d, Space: 0x20, Tab: 0x09, Insert: 0x2d, Delete: 0x2e, Home: 0x24,
  End: 0x23, PageUp: 0x21, PageDown: 0x22, Up: 0x26, Down: 0x28, Left: 0x25, Right: 0x27, Scrolllock: 0x91,
  PrintScreen: 0x2c, Backspace: 0x08,
};

export interface Win32Binding {
  mods: number;
  vk: number;
}

/**
 * RegisterHotKey bindings for a hotkey. With Ctrl held, the Pause key arrives as VK_CANCEL (Ctrl+Break), so
 * Ctrl+...+Pause registers both codes.
 */
export function toWin32Bindings(h: Hotkey): Win32Binding[] | undefined {
  let mods = MOD_NOREPEAT;
  if (h.modifiers.includes("alt")) mods |= MOD_ALT;
  if (h.modifiers.includes("ctrl")) mods |= MOD_CONTROL;
  if (h.modifiers.includes("shift")) mods |= MOD_SHIFT;
  if (h.modifiers.includes("super")) mods |= MOD_WIN;
  let vk = VK[h.key];
  if (vk === undefined && /^F\d{1,2}$/.test(h.key)) vk = 0x70 + Number(h.key.slice(1)) - 1;
  if (vk === undefined && /^[A-Z0-9]$/.test(h.key)) vk = h.key.charCodeAt(0);
  if (vk === undefined) return undefined;
  const out: Win32Binding[] = [{ mods, vk }];
  if (h.key === "Pause" && h.modifiers.includes("ctrl")) out.push({ mods, vk: VK_CANCEL });
  return out;
}
