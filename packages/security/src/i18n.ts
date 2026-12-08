import { readFileSync } from "node:fs";
import type { Locale } from "@teambot/contracts";

type Messages = Record<string, string>;
const cache = new Map<Locale, Messages>();

function messages(locale: Locale): Messages {
  let m = cache.get(locale);
  if (!m) {
    m = JSON.parse(readFileSync(new URL(`../i18n/${locale}.json`, import.meta.url), "utf8")) as Messages;
    cache.set(locale, m);
  }
  return m;
}

export function t(locale: Locale | undefined, key: string, vars: Record<string, string> = {}): string {
  const lang: Locale = locale === "en" ? "en" : "nl";
  const template = messages(lang)[key] ?? messages("en")[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? "");
}
