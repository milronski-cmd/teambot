import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Locale } from "@teambot/contracts";

type Dict = Record<string, string>;

const load = (locale: Locale): Dict =>
  JSON.parse(readFileSync(fileURLToPath(new URL(`../i18n/${locale}.json`, import.meta.url)), "utf8")) as Dict;

const dicts: Partial<Record<Locale, Dict>> = {};

/** Notices the model gateway writes for the person; falls back to English, then the key. */
export function t(locale: Locale, key: string, vars: Record<string, string | number> = {}): string {
  const dict = (dicts[locale] ??= load(locale));
  const en = (dicts.en ??= load("en"));
  const text = dict[key] ?? en[key] ?? key;
  return text.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, k: string) => String(vars[k] ?? ""));
}

