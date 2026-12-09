import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PROMPTS_DIR = fileURLToPath(new URL("../../../prompts/council/", import.meta.url));

export type PromptName = "critic.system" | "critic.user" | "change-necessity.system" | "change-necessity.user" | "tools";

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

export interface ToolDoc {
  description: string;
  /** Field path ("evidence.claim" for a field of an array item) -> description. */
  fields: Record<string, string>;
}

/**
 * Parses tools.md: one "## <tool id>" section per tool, a description paragraph, then "- `field`: text" lines.
 */
export function parseToolDocs(markdown: string): Record<string, ToolDoc> {
  const docs: Record<string, ToolDoc> = {};
  let current: { id: string; text: string[]; fields: Record<string, string> } | undefined;
  const flush = (): void => {
    if (current) docs[current.id] = { description: current.text.join("\n").trim(), fields: current.fields };
  };
  for (const line of markdown.split(/\r?\n/)) {
    const heading = /^## +(\S+)\s*$/.exec(line);
    if (heading) {
      flush();
      current = { id: heading[1]!, text: [], fields: {} };
      continue;
    }
    if (!current) continue;
    const field = /^- `([\w.]+)`: *(.+)$/.exec(line);
    if (field) current.fields[field[1]!] = field[2]!.trim();
    else current.text.push(line);
  }
  flush();
  return docs;
}

type JsonSchema = { properties?: Record<string, JsonSchema>; items?: JsonSchema; description?: string; [k: string]: unknown };

/** Puts the field descriptions of a ToolDoc into a JSON Schema (object properties, array items). */
export function describeFields(schema: Record<string, unknown>, fields: Record<string, string>): Record<string, unknown> {
  for (const [path, text] of Object.entries(fields)) {
    let node: JsonSchema | undefined = schema as JsonSchema;
    for (const key of path.split(".")) {
      const holder: JsonSchema | undefined = node?.properties ? node : node?.items;
      node = holder?.properties?.[key];
    }
    if (node) node.description = text;
  }
  return schema;
}
