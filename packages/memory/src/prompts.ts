import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PROMPTS_DIR = fileURLToPath(new URL("../../../prompts/memory/", import.meta.url));

export type PromptName = "capture" | "contradiction" | "lessons" | "consolidate" | "snapshot" | "recall" | "untrusted" | "tools";

export interface Prompts {
  /** The prompt file with {{name}} placeholders filled in. */
  render(name: PromptName, vars?: Record<string, string>): string;
  /** "## <key>" sections of a prompt file, e.g. tool descriptions. */
  sections(name: PromptName): Record<string, string>;
}

/** Prompts are Markdown files under prompts/memory/, read at runtime (never strings in code). */
export function createPrompts(dir: string = DEFAULT_PROMPTS_DIR): Prompts {
  const cache = new Map<string, string>();
  const load = (name: PromptName): string => {
    let text = cache.get(name);
    if (text === undefined) {
      text = readFileSync(join(dir, `${name}.md`), "utf8").replace(/^﻿/, "").replace(/\r\n/g, "\n");
      cache.set(name, text);
    }
    return text;
  };
  return {
    render(name, vars = {}) {
      return load(name).replace(/\{\{(\w+)\}\}/g, (_m, key: string) => vars[key] ?? "").trim();
    },
    sections(name) {
      const out: Record<string, string> = {};
      let key: string | undefined;
      let buf: string[] = [];
      const flush = () => {
        if (key) out[key] = buf.join("\n").trim();
      };
      for (const line of load(name).split("\n")) {
        const m = /^##\s+(\S+)\s*$/.exec(line);
        if (m) {
          flush();
          key = m[1];
          buf = [];
        } else if (key) buf.push(line);
      }
      flush();
      return out;
    },
  };
}
