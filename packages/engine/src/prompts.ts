import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PROMPTS_DIR = fileURLToPath(new URL("../../../prompts/engine/", import.meta.url));

export const PROMPT_FILES = [
  "system",
  "today",
  "autonomy",
  "agent",
  "task",
  "skill-required",
  "skills-available",
  "memory",
  "context",
  "history",
  "thread-news",
  "tools",
  "tool-listing",
  "loop-warning",
  "report-missing",
] as const;
export type PromptName = (typeof PROMPT_FILES)[number];

export interface ToolDoc {
  description: string;
  params: Record<string, string>;
}

/** Engine prompts, read from Markdown files. Read once per run so edits apply to the next run. */
export class Prompts {
  private readonly texts: Map<PromptName, string>;

  private constructor(texts: Map<PromptName, string>) {
    this.texts = texts;
  }

  static load(dir: string = DEFAULT_PROMPTS_DIR): Prompts {
    const texts = new Map<PromptName, string>();
    for (const name of PROMPT_FILES) {
      texts.set(name, readFileSync(join(dir, `${name}.md`), "utf8").replace(/\r\n/g, "\n"));
    }
    return new Prompts(texts);
  }

  raw(name: PromptName): string {
    return this.texts.get(name) ?? "";
  }

  /** Replaces {{key}}; unknown keys become empty. Blank-line runs left by empty values are collapsed. */
  render(name: PromptName, vars: Record<string, string | number | undefined> = {}): string {
    return renderTemplate(this.raw(name), vars);
  }

  /** "## <key>" sections of a prompt file. */
  sections(name: PromptName): Map<string, string> {
    return parseSections(this.raw(name));
  }

  /** Tool descriptions and parameter descriptions from tools.md. */
  toolDocs(): Map<string, ToolDoc> {
    const docs = new Map<string, ToolDoc>();
    for (const [id, body] of this.sections("tools")) {
      const params: Record<string, string> = {};
      const lines: string[] = [];
      for (const line of body.split("\n")) {
        const m = /^- `([A-Za-z0-9_]+)`: (.+)$/.exec(line.trim());
        if (m?.[1] && m[2]) params[m[1]] = m[2].trim();
        else lines.push(line);
      }
      docs.set(id, { description: lines.join("\n").trim(), params });
    }
    return docs;
  }
}

/**
 * {{key}} is replaced by the value; {{#key}}…{{/key}} is kept only when key is non-empty and
 * {{^key}}…{{/key}} only when it is empty.
 */
export function renderTemplate(template: string, vars: Record<string, string | number | undefined>): string {
  const filled = (key: string) => {
    const v = vars[key];
    return v !== undefined && String(v).trim() !== "";
  };
  const sectioned = template.replace(/\{\{([#^])([A-Za-z0-9_]+)\}\}([\s\S]*?)\{\{\/\2\}\}/g, (_, mode: string, key: string, inner: string) =>
    (mode === "#") === filled(key) ? inner : "",
  );
  const out = sectioned.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_, key: string) => {
    const v = vars[key];
    return v === undefined ? "" : String(v);
  });
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

export function parseSections(text: string): Map<string, string> {
  const sections = new Map<string, string>();
  let current: string | undefined;
  let buf: string[] = [];
  const flush = () => {
    if (current !== undefined) sections.set(current, buf.join("\n").trim());
  };
  for (const line of text.split("\n")) {
    const m = /^## (\S+)\s*$/.exec(line);
    if (m?.[1]) {
      flush();
      current = m[1];
      buf = [];
    } else if (current !== undefined) {
      buf.push(line);
    }
  }
  flush();
  return sections;
}
