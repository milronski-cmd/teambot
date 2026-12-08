import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ModelGateway } from "@teambot/contracts";
import type { Judge } from "./checks.ts";
import type { Observation } from "./services.ts";

export const DEFAULT_PROMPTS_DIR = fileURLToPath(new URL("../../prompts/evals/", import.meta.url));

export function loadPrompt(name: string, dir = DEFAULT_PROMPTS_DIR): string {
  if (!/^[a-z0-9/-]+$/.test(name)) throw new Error(`invalid prompt name "${name}"`);
  return readFileSync(join(dir, `${name}.md`), "utf8").replace(/\r\n/g, "\n");
}

export const fillTemplate = (template: string, vars: Record<string, string>): string =>
  template.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? "");

const JudgeVerdict = z.object({ pass: z.boolean(), score: z.number().min(0).max(1).optional(), reason: z.string().default("") });

const JUDGE_SCHEMA = {
  type: "object",
  properties: { pass: { type: "boolean" }, score: { type: "number" }, reason: { type: "string" } },
  required: ["pass", "reason"],
};

function parseVerdict(json: unknown, text: string): z.infer<typeof JudgeVerdict> {
  if (json !== undefined) return JudgeVerdict.parse(json);
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) throw new Error("judge returned no JSON");
  return JudgeVerdict.parse(JSON.parse(m[0]));
}

/** LLM-as-judge for free-text replies, graded against a versioned rubric in prompts/evals/rubrics/. */
export function createJudge(deps: { model: ModelGateway; promptsDir?: string; retries?: number }): Judge {
  const dir = deps.promptsDir ?? DEFAULT_PROMPTS_DIR;
  return async (rubric: string, subject: string, o: Observation) => {
    const assignment = o.scenario.act.map((s) => ("text" in s && typeof s.text === "string" ? s.text : "")).filter(Boolean).join("\n");
    const system = fillTemplate(loadPrompt("judge", dir), {
      rubric: loadPrompt(`rubrics/${rubric}`, dir),
      scenario: `${o.scenario.title}: ${o.scenario.behavior}`,
      assignment,
      language: o.scenario.locale === "nl" ? "Dutch" : "English",
    });
    let lastErr: unknown;
    for (let i = 0; i <= (deps.retries ?? 1); i++) {
      try {
        const res = await deps.model.generate({
          role: "critic",
          system,
          messages: [{ role: "user", parts: [{ type: "text", text: subject }] }],
          responseSchema: JUDGE_SCHEMA,
          temperature: 0,
        });
        const v = parseVerdict(res.json, res.text);
        const pass = v.pass && (v.score === undefined || v.score >= 0.5);
        return { pass, detail: `judge (${res.model}): ${v.reason}` };
      } catch (err) {
        lastErr = err;
      }
    }
    return { pass: false, detail: `judge failed: ${String(lastErr)}` };
  };
}
