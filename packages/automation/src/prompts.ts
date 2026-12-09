import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const defaultPromptsDir = (): string => fileURLToPath(new URL("../../../prompts/automation/", import.meta.url));

/** With a language, its own version (<name>.<language>.md) when there is one; otherwise <name>.md. */
export function loadPrompt(dir: string, name: string, language?: string): string {
  const own = language ? join(dir, `${name}.${language}.md`) : undefined;
  return readFileSync(own && existsSync(own) ? own : join(dir, `${name}.md`), "utf8");
}

/**
 * Minimal template: {{name}} is replaced; {{#name}}...{{/name}} is kept only when the value is non-empty.
 * Values are inserted once and never re-scanned, so data cannot inject template syntax.
 */
export function renderPrompt(template: string, vars: Record<string, string | undefined>): string {
  const withSections = template.replace(/\{\{#(\w+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_m, name: string, body: string) => (vars[name] ? body : ""));
  return withSections.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => vars[name] ?? "").trim() + "\n";
}
