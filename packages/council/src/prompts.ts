import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PROMPTS_DIR = fileURLToPath(new URL("../../../prompts/council/", import.meta.url));

export type PromptName = "critic.system" | "critic.user" | "change-necessity.system" | "change-necessity.user";

/** Loads prompts/council/<name>.md once per loader and fills {{placeholders}}. */
export function createPromptLoader(dir: string = DEFAULT_PROMPTS_DIR) {
  const cache = new Map<PromptName, string>();
  return function render(name: PromptName, vars: Record<string, string> = {}): string {
    let body = cache.get(name);
    if (body === undefined) {
      body = readFileSync(join(dir, `${name}.md`), "utf8");
      cache.set(name, body);
    }
    return body.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => vars[key] ?? whole);
  };
}

export type PromptLoader = ReturnType<typeof createPromptLoader>;
