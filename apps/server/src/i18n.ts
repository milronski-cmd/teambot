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

/**
 * The language a device asks for (Accept-Language, in its order of preference) when it is Dutch or English;
 * undefined when it asks for neither, so the caller falls back to Settings.locale.
 */
export function requestedLocale(acceptLanguage: string | undefined): Locale | undefined {
  const tags = (acceptLanguage ?? "")
    .split(",")
    .map((part) => {
      const [tag = "", ...params] = part.trim().toLowerCase().split(";");
      const q = Number(params.find((p) => p.trim().startsWith("q="))?.trim().slice(2) ?? "1");
      return { lang: tag.split("-")[0] ?? "", q: Number.isFinite(q) ? q : 0 };
    })
    .filter((x) => x.q > 0)
    .sort((a, b) => b.q - a.q);
  const hit = tags.find((x) => x.lang === "nl" || x.lang === "en");
  return hit ? (hit.lang as Locale) : undefined;
}

const cached = new Map<Locale, Translate>();

/** createTranslator for the default i18n folder, loaded once per locale. */
export function translatorFor(locale: Locale): Translate {
  let tr = cached.get(locale);
  if (!tr) cached.set(locale, (tr = createTranslator(locale)));
  return tr;
}

export function createTranslator(locale: Locale, dir = defaultDirs.i18n): Translate {
  const load = (l: Locale) => JSON.parse(readFileSync(join(dir, `${l}.json`), "utf8")) as Record<string, string>;
  const primary = load(locale);
  const fallback = locale === "en" ? primary : load("en");
  return (key, vars = {}) => (primary[key] ?? fallback[key] ?? key).replace(/\{(\w+)\}/g, (_, k: string) => String(vars[k] ?? `{${k}}`));
}
