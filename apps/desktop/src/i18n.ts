import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

export type DesktopLocale = "nl" | "en";
export type Translate = (key: string, vars?: Record<string, string | number>) => string;

export const defaultI18nDir = (): string => fileURLToPath(new URL("../i18n/", import.meta.url));

export function pickLocale(preferred: string | undefined): DesktopLocale {
  return preferred?.toLowerCase().startsWith("nl") ? "nl" : "en";
}

/**
 * Loads i18n/<locale>.json with English as fallback; unknown keys render as the key itself. A numeric `count` picks
 * "<key>_one" or "<key>_other" when the table has them.
 */
export function createTranslator(deps: { locale: DesktopLocale; dir?: string; read?: (path: string) => string }): Translate {
  const dir = deps.dir ?? defaultI18nDir();
  const read = deps.read ?? ((p: string) => readFileSync(p, "utf8"));
  const load = (l: DesktopLocale): Record<string, string> => {
    try {
      return JSON.parse(read(join(dir, `${l}.json`))) as Record<string, string>;
    } catch {
      return {};
    }
  };
  const fallback = load("en");
  const table = deps.locale === "en" ? fallback : { ...fallback, ...load(deps.locale) };
  return (key, vars) => {
    const form = typeof vars?.count === "number" ? `${key}_${vars.count === 1 ? "one" : "other"}` : undefined;
    const text = (form !== undefined ? table[form] : undefined) ?? table[key] ?? key;
    if (!vars) return text;
    return text.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m));
  };
}
