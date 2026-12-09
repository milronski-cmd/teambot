import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PROMPTS_DIR = fileURLToPath(new URL("../../../prompts/drivers/", import.meta.url));

export type PromptName = "system-update" | "turn-context" | "acp-instructions" | "permission-denied" | "question-unavailable" | "json-answer";

/** Loads prompts/drivers/*.md at runtime; the leading HTML comment documents the prompt and is not sent. */
export class Prompts {
  private dir: string;
  private cache = new Map<PromptName, string>();

  constructor(dir: string = DEFAULT_PROMPTS_DIR) {
    this.dir = dir;
  }

  render(name: PromptName, vars: Record<string, string>): string {
    let template = this.cache.get(name);
    if (template === undefined) {
      template = readFileSync(join(this.dir, `${name}.md`), "utf8").replace(/^﻿?\s*<!--[\s\S]*?-->\s*/, "").trimEnd();
      this.cache.set(name, template);
    }
    return template.replace(/\{\{(\w+)\}\}/g, (_m, key: string) => vars[key] ?? "");
  }
}
