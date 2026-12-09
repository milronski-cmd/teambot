import { readFileSync } from "node:fs";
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
  get(name: PromptName): string;
  render(name: PromptName, vars: Record<string, string | number | undefined>): string;
}

/** Loads Markdown prompts lazily and caches them; {{name}} placeholders are replaced on render. */
export function createPrompts(dir: string = defaultPromptsDir()): Prompts {
  const cache = new Map<string, string>();
  const get = (name: PromptName): string => {
    let text = cache.get(name);
    if (text === undefined) {
      text = readFileSync(join(dir, `${name}.md`), "utf8").replace(/\r\n/g, "\n").trim();
      cache.set(name, text);
    }
    return text;
  };
  return {
    get,
    render(name, vars) {
      return get(name).replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => {
        const v = vars[key];
        return v === undefined ? "" : String(v);
      });
    },
  };
}
