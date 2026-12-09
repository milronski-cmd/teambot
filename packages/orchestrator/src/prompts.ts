import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** Repo-root folders this package reads at runtime (prompts and agent templates). */
export const defaultPromptsDir = (): string => fileURLToPath(new URL("../../../prompts/orchestrator/", import.meta.url));
export const defaultTemplatesDir = (): string => fileURLToPath(new URL("../../../templates/agents/", import.meta.url));

export type PromptName =
  | "understand"
  | "understand-proposed"
  | "measured-later"
  | "task-contract"
  | "turn-report"
  | "chief-of-staff"
  | "specialist"
  | "verify"
  | "draft-agent"
  | "ladder-retry"
  | "ladder-other-approach"
  | "ladder-consult"
  | "ladder-user-answer"
  | "earlier-turns"
  | "refused-tools"
  | "rework"
  | "subtask-results"
  | "delegation-refused"
  | "follow-up"
  | "attachments"
  | "chat"
  | "chat-history"
  | "goal-review-context"
  | "tool-task-create"
  | "tool-task-status"
  | "tool-resource-claim"
  | "tool-kpi-record";

export interface Prompts {
  /**
   * With a language, its own version (<name>.<language>.md) when there is one: for prompts whose text becomes what the
   * person sees, such as a task's goal. Without one, or when there is none, <name>.md.
   */
  get(name: PromptName, language?: string): string;
  render(name: PromptName, vars: Record<string, string | number | undefined>, language?: string): string;
}

/** Loads Markdown prompts lazily and caches them; {{name}} placeholders are replaced on render. */
export function createPrompts(dir: string = defaultPromptsDir()): Prompts {
  const cache = new Map<string, string>();
  const get = (name: PromptName, language?: string): string => {
    const key = language ? `${name}.${language}` : name;
    let text = cache.get(key);
    if (text === undefined) {
      const own = language ? join(dir, `${name}.${language}.md`) : undefined;
      text = readFileSync(own && existsSync(own) ? own : join(dir, `${name}.md`), "utf8").replace(/\r\n/g, "\n").trim();
      cache.set(key, text);
    }
    return text;
  };
  return {
    get,
    render(name, vars, language) {
      return get(name, language).replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => {
        const v = vars[key];
        return v === undefined ? "" : String(v);
      });
    },
  };
}
