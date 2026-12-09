import { crc32, deflateSync } from "node:zlib";
import type { TrayLevel } from "../status.ts";

export type Rgb = readonly [number, number, number];

/**
 * The dashboard's light tokens (apps/web/src/styles.css): off --field, needs-you --warning, pc-control --danger, error
 * --danger-text. idle and working keep the hue of --success and --accent but are lighter on purpose: a 16 px badge
 * needs 3:1 contrast on both the dark and the light Windows taskbar (README "Kleuren", checked in test/ui.test.ts).
 */
export const LEVEL_COLORS: Record<TrayLevel, Rgb> = {
  off: [141, 145, 151],
  idle: [49, 151, 81],
  working: [32, 153, 147],
  "needs-you": [228, 153, 33],
  "pc-control": [204, 52, 48],
  error: [172, 26, 28],
};

/** Anti-aliased filled circle with a darker rim on a transparent square (RGBA, row-major). */
export function drawBadge(size: number, color: Rgb, opts: { innerDot?: boolean } = {}): Buffer {
  const out = Buffer.alloc(size * size * 4);
  const c = (size - 1) / 2;
  const r = size / 2 - 0.5;
  const rim = Math.max(1, size / 16);
  const dot = size / 6;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - c, y - c);
      const alpha = Math.max(0, Math.min(1, r - d + 0.5));
      if (alpha <= 0) continue;
      const inRim = d > r - rim;
      const inDot = opts.innerDot === true && d < dot;
      const shade = inDot ? 1 : inRim ? 0.72 : 1;
      const base: Rgb = inDot ? [255, 255, 255] : color;
      const i = (y * size + x) * 4;
      out[i] = Math.round(base[0] * shade);
      out[i + 1] = Math.round(base[1] * shade);
      out[i + 2] = Math.round(base[2] * shade);
      out[i + 3] = Math.round(alpha * 255);
    }
  }
  return out;
}

const chunk = (type: string, data: Buffer): Buffer => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body) >>> 0);
  return Buffer.concat([len, body, crc]);
};

/** Minimal PNG encoder (8-bit RGBA, no filtering), enough for generated tray and window icons. */
export function encodePng(rgba: Buffer, width: number, height: number): Buffer {
  if (rgba.length !== width * height * 4) throw new Error("rgba buffer does not match width x height");
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** PNG bytes for a tray level at 1x (16 px) and 2x (32 px). */
export function trayIconPngs(level: TrayLevel): { x1: Buffer; x2: Buffer } {
  const color = LEVEL_COLORS[level];
  const innerDot = level === "pc-control";
  return {
    x1: encodePng(drawBadge(16, color, { innerDot }), 16, 16),
    x2: encodePng(drawBadge(32, color, { innerDot }), 32, 32),
  };
}
