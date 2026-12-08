import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

type Lang = "nl" | "en";
const cache = new Map<Lang, Record<string, string>>();

function messages(lang: Lang): Record<string, string> {
  let m = cache.get(lang);
  if (!m) {
    m = JSON.parse(readFileSync(fileURLToPath(new URL(`../i18n/${lang}.json`, import.meta.url)), "utf8")) as Record<string, string>;
    cache.set(lang, m);
  }
  return m;
}

export function t(lang: Lang, key: string, vars: Record<string, string> = {}): string {
  const template = messages(lang)[key] ?? messages("en")[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
}
