import { readFileSync } from "node:fs";
import type { Locale } from "@teambot/contracts";

const load = (locale: Locale): Record<string, string> =>
  JSON.parse(readFileSync(new URL(`./i18n/${locale}.json`, import.meta.url), "utf8")) as Record<string, string>;

const catalogs: Record<Locale, Record<string, string>> = { nl: load("nl"), en: load("en") };

export type Translate = (key: string, vars?: Record<string, string | number>) => string;

export function translator(locale: () => Locale): Translate {
  return (key, vars) => {
    const text = catalogs[locale()]?.[key] ?? catalogs.en[key] ?? key;
    return vars ? text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : text;
  };
}
