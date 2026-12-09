import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Rgb = readonly [number, number, number];

/** The dashboard's colour tokens (apps/web/src/styles.css) of one theme, converted to sRGB. */
export function dashboardTokens(theme: "light" | "dark"): Record<string, Rgb> {
  const css = readFileSync(join(import.meta.dirname, "..", "..", "web", "src", "styles.css"), "utf8");
  const block = new RegExp(`${theme === "light" ? ":root" : "\\.dark"} \\{([^}]*)\\}`).exec(css)?.[1] ?? "";
  const out: Record<string, Rgb> = {};
  for (const m of block.matchAll(/--([a-z0-9-]+): oklch\(([\d.]+) ([\d.]+) ([\d.]+)\);/g)) out[m[1]!] = oklchToRgb(Number(m[2]), Number(m[3]), Number(m[4]));
  return out;
}

/** OKLCH to 8-bit sRGB (Björn Ottosson's OKLab matrices), clipped to the gamut. */
export function oklchToRgb(l: number, c: number, h: number): Rgb {
  const a = c * Math.cos((h * Math.PI) / 180);
  const b = c * Math.sin((h * Math.PI) / 180);
  const l1 = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m1 = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s1 = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const lin = [
    4.0767416621 * l1 - 3.3077115913 * m1 + 0.2309699292 * s1,
    -1.2684380046 * l1 + 2.6097574011 * m1 - 0.3413193965 * s1,
    -0.0041960863 * l1 - 0.7034186147 * m1 + 1.707614701 * s1,
  ];
  const gamma = (x: number) => Math.round(255 * Math.min(1, Math.max(0, x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055)));
  return [gamma(lin[0]!), gamma(lin[1]!), gamma(lin[2]!)];
}

export const hex = (c: Rgb): string => `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;

/** WCAG 2 contrast ratio. */
export function contrast(x: Rgb, y: Rgb): number {
  const lum = (c: Rgb) => {
    const ch = (v: number) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * ch(c[0]) + 0.7152 * ch(c[1]) + 0.0722 * ch(c[2]);
  };
  const [hi, lo] = [lum(x), lum(y)].sort((p, q) => q - p) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Hue in degrees (HSV), enough to tell green from teal from amber from red. */
export function hue([r, g, b]: Rgb): number {
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  if (d === 0) return 0;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}
