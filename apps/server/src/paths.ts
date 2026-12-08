import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripFrontMatter } from "./templates.ts";

export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

export const defaultDirs = {
  prompts: join(REPO_ROOT, "prompts", "server"),
  templates: join(REPO_ROOT, "templates", "agents"),
  webDist: join(REPO_ROOT, "apps", "web", "dist"),
  i18n: fileURLToPath(new URL("../i18n/", import.meta.url)),
};

/** Prompts are Markdown files with a version header; the body is what the model sees. */
export function loadPrompt(dir: string, name: string): string {
  return stripFrontMatter(readFileSync(join(dir, `${name}.md`), "utf8")).trim();
}
