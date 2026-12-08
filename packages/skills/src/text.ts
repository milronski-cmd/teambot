import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Locale } from "@teambot/contracts";

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, "../../..");
export const DEFAULT_BUILTIN_DIR = join(REPO_ROOT, "skills");
export const DEFAULT_PROMPTS_DIR = join(REPO_ROOT, "prompts", "skills");
const I18N_DIR = resolve(here, "../i18n");

export function render(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ""));
}

/** Splits a prompt file into `<!-- name -->` sections; text before the first marker is "header". */
export function sections(markdown: string): Map<string, string> {
  const out = new Map<string, string>();
  const parts = markdown.replace(/\r\n?/g, "\n").split(/^<!--\s*([\w-]+)\s*-->\s*$/m);
  out.set("header", (parts[0] ?? "").trim());
  for (let i = 1; i < parts.length; i += 2) out.set(parts[i]!, (parts[i + 1] ?? "").trim());
  return out;
}

export class Prompts {
  private dir: string;
  private cache = new Map<string, string>();
  constructor(dir: string) {
    this.dir = dir;
  }
  get(name: string): string {
    const hit = this.cache.get(name);
    if (hit !== undefined) return hit;
    const file = join(this.dir, `${name}.md`);
    if (!existsSync(file)) throw new Error(`Missing prompt file ${file}`);
    const text = readFileSync(file, "utf8");
    this.cache.set(name, text);
    return text;
  }
}

export class Messages {
  private table: Record<string, string>;
  constructor(locale: Locale) {
    const file = join(I18N_DIR, `${locale}.json`);
    this.table = JSON.parse(readFileSync(existsSync(file) ? file : join(I18N_DIR, "en.json"), "utf8")) as Record<string, string>;
  }
  t(key: string, vars: Record<string, string | number> = {}): string {
    return render(this.table[key] ?? key, vars);
  }
}
