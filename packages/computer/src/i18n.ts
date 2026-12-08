import { readFileSync } from "node:fs";

type Messages = Record<string, string>;

const load = (lang: string): Messages =>
  JSON.parse(readFileSync(new URL(`./i18n/${lang}.json`, import.meta.url), "utf8")) as Messages;

const catalogs: Record<"nl" | "en", Messages> = { nl: load("nl"), en: load("en") };

export function t(lang: "nl" | "en", key: string, vars: Record<string, string> = {}): string {
  const template = catalogs[lang][key] ?? catalogs.en[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? `{${k}}`);
}
