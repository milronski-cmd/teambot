import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const DEFAULT_PROMPTS_DIR = fileURLToPath(new URL("../../../prompts/computer/", import.meta.url));

/** Tool descriptions live in prompts/computer/tools/<toolId>.md (versioned with the repo, loaded at runtime). */
export function loadToolPrompt(dir: string, toolId: string): string {
  const file = join(dir, "tools", `${toolId}.md`);
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    throw new Error(`missing tool prompt ${file}`);
  }
}
