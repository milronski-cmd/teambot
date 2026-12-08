import { readFileSync } from "node:fs";
import { join } from "node:path";
import { defaultDirs } from "./paths.ts";

export type Locale = "nl" | "en";
export type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** TEAMBOT_LOCALE, else the system locale; Dutch for nl-*, English otherwise. */
export function detectLocale(env: Record<string, string | undefined>): Locale {
  const pick = env.TEAMBOT_LOCALE ?? Intl.DateTimeFormat().resolvedOptions().locale;
  return pick.toLowerCase().startsWith("nl") ? "nl" : "en";
}

export function createTranslator(locale: Locale, dir = defaultDirs.i18n): Translate {
  const load = (l: Locale) => JSON.parse(readFileSync(join(dir, `${l}.json`), "utf8")) as Record<string, string>;
  const primary = load(locale);
  const fallback = locale === "en" ? primary : load("en");
  return (key, vars = {}) => (primary[key] ?? fallback[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? `{${k}}`));
}
