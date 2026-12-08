import { readFileSync } from "node:fs";

type Dict = Record<string, string>;
const cache = new Map<string, Dict>();

function dict(locale: string): Dict {
  let d = cache.get(locale);
  if (!d) {
    d = JSON.parse(readFileSync(new URL(`./i18n/${locale}.json`, import.meta.url), "utf8")) as Dict;
    cache.set(locale, d);
  }
  return d;
}

export function translator(locale: "nl" | "en"): (key: string, params?: Record<string, string | number>) => string {
  return (key, params = {}) => {
    const template = dict(locale)[key] ?? dict("en")[key] ?? key;
    return template.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m));
  };
}
