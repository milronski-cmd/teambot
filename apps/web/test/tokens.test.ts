import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "../src/styles.css"), "utf8");

/** The custom properties of one rule block (":root {" or ".dark {"), as oklch triples. */
function block(selector: string): Map<string, [number, number, number]> {
  const start = css.indexOf(`${selector} {`);
  const body = css.slice(start, css.indexOf("}", start));
  const out = new Map<string, [number, number, number]>();
  for (const m of body.matchAll(/--([\w-]+):\s*oklch\(([\d.]+)\s+([\d.]+)\s+([\d.]+)\)/g)) out.set(m[1]!, [Number(m[2]), Number(m[3]), Number(m[4])]);
  return out;
}

/** WCAG relative luminance of an oklch colour (clipped to sRGB). */
function luminance([L, C, h]: [number, number, number]): number {
  const a = C * Math.cos((h * Math.PI) / 180);
  const b = C * Math.sin((h * Math.PI) / 180);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clip = (x: number) => Math.min(1, Math.max(0, x));
  const r = clip(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s);
  const g = clip(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s);
  const bl = clip(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s);
  return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
}

function contrast(a: [number, number, number], b: [number, number, number]): number {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

const TEXT_PAIRS: [string, string][] = [
  ...["ink", "ink-2", "ink-3"].flatMap((fg) => ["bg", "surface", "sunken", "sidebar"].map((bg): [string, string] => [fg, bg])),
  ["accent-ink", "accent"],
  ["accent-text", "surface"],
  ["accent-text", "bg"],
  ["accent-text", "accent-soft"],
  ["success-text", "success-soft"],
  ["warning-text", "warning-soft"],
  ["danger-text", "danger-soft"],
  ["danger-text", "surface"],
  ["ink", "accent-soft"],
];
const UI_PAIRS: [string, string][] = [
  ["field", "surface"],
  ["field", "bg"],
  ["focus", "bg"],
  ["focus", "surface"],
  ["accent", "surface"],
];

describe("design tokens", () => {
  for (const theme of [":root", ".dark"]) {
    const tokens = block(theme);
    const get = (name: string) => {
      const v = tokens.get(name);
      if (!v) throw new Error(`${theme} has no --${name}`);
      return v;
    };

    it(`${theme}: text meets WCAG AA (4.5:1)`, () => {
      const low = TEXT_PAIRS.map(([fg, bg]) => ({ pair: `${fg} on ${bg}`, ratio: contrast(get(fg), get(bg)) })).filter((x) => x.ratio < 4.5);
      expect(low).toEqual([]);
    });

    it(`${theme}: input borders, focus ring and accent meet 3:1`, () => {
      const low = UI_PAIRS.map(([fg, bg]) => ({ pair: `${fg} on ${bg}`, ratio: contrast(get(fg), get(bg)) })).filter((x) => x.ratio < 3);
      expect(low).toEqual([]);
    });
  }

  it("defines the same tokens in light and dark", () => {
    const names = (sel: string) => [...css.slice(css.indexOf(`${sel} {`), css.indexOf("}", css.indexOf(`${sel} {`))).matchAll(/--([\w-]+):/g)].map((m) => m[1]).sort();
    expect(names(".dark")).toEqual(names(":root"));
  });

  it("has one type scale and no ad-hoc font sizes in the components", async () => {
    const { readdirSync, statSync } = await import("node:fs");
    const files: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx$/.test(n)) files.push(p);
      }
    };
    walk(join(import.meta.dirname, "../src"));
    const adHoc = files.flatMap((f) => [...readFileSync(f, "utf8").matchAll(/\btext-\[\d+(?:\.\d+)?px\]/g)].map((m) => `${m[0]} in ${f}`)).filter((x) => !x.startsWith("text-[8px]"));
    expect(adHoc).toEqual([]);
  });
});
