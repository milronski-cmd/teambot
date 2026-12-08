import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export type Locale = "nl" | "en";
type Dict = Record<string, string>;

const load = (locale: Locale): Dict =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../i18n/${locale}.json`, import.meta.url)), "utf8")) as Dict;

const dicts: Partial<Record<Locale, Dict>> = {};

/** User-facing strings of this package; falls back to English, then to the key. */
export function t(locale: Locale, key: string, vars: Record<string, string | number> = {}): string {
  const dict = (dicts[locale] ??= load(locale));
  const en = (dicts.en ??= load("en"));
  const text = dict[key] ?? en[key] ?? key;
  return text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k: string) => String(vars[k] ?? ""));
}
