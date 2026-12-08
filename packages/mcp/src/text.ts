import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locale } from "@teambot/contracts";

const DEFAULT_PROMPTS_DIR = fileURLToPath(new URL("../../../prompts/mcp/", import.meta.url));
const I18N_DIR = fileURLToPath(new URL("../i18n/", import.meta.url));

/** Model-facing text lives in prompts/mcp/<name>.md (versioned with the repo, never inline in code). */
export function promptLoader(dir = DEFAULT_PROMPTS_DIR): (name: string) => string {
  const cache = new Map<string, string>();
  return (name) => {
    let text = cache.get(name);
    if (text === undefined) {
      text = readFileSync(join(dir, `${name}.md`), "utf8").replace(/^<!--[\s\S]*?-->\s*/, "").trim();
      cache.set(name, text);
    }
    return text;
  };
}

export type Messages = Record<string, string>;

/** User-facing text in i18n/<locale>.json; "{name}" placeholders are filled from vars. */
export function messages(locale: Locale = "nl"): (key: string, vars?: Record<string, string>) => string {
  const load = (l: string): Messages => JSON.parse(readFileSync(join(I18N_DIR, `${l}.json`), "utf8")) as Messages;
  const primary = load(locale);
  const fallback = locale === "en" ? primary : load("en");
  return (key, vars = {}) => (primary[key] ?? fallback[key] ?? key).replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
}
