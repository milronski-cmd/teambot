import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { ModelGateway, ModelRole } from "@teambot/contracts";

export const DEFAULT_PROMPTS_DIR = fileURLToPath(new URL("../../../prompts/knowledge/", import.meta.url));

export type PromptName = "relevance" | "summarize" | "confirm" | "reflect" | "evaluate-forwarded" | "tools";

export function createPromptLoader(dir: string = DEFAULT_PROMPTS_DIR) {
  const cache = new Map<string, string>();
  return (name: PromptName, vars: Record<string, string> = {}): string => {
    let body = cache.get(name);
    if (body === undefined) {
      body = readFileSync(join(dir, `${name}.md`), "utf8");
      cache.set(name, body);
    }
    return body.replace(/\{\{(\w+)\}\}/g, (m, key: string) => vars[key] ?? m);
  };
}

/** "## <name>" sections of a prompt file (the header comment and text before the first section are ignored). */
export function promptSections(body: string): Map<string, string> {
  const out = new Map<string, string>();
  let name: string | undefined;
  let lines: string[] = [];
  const flush = () => {
    if (name) out.set(name, lines.join("\n").trim());
  };
  for (const line of body.split(/\r?\n/)) {
    const m = /^##\s+(\S+)\s*$/.exec(line);
    if (m?.[1]) {
      flush();
      name = m[1];
      lines = [];
    } else lines.push(line);
  }
  flush();
  return out;
}

export class ModelOutputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelOutputError";
  }
}

/** Pulls the first JSON object/array out of model text (code fences and chatter around it are ignored). */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text)?.[1];
  const candidate = (fenced ?? text).trim();
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.search(/[[{]/);
    if (start < 0) throw new ModelOutputError("Model returned no JSON");
    const open = candidate[start];
    const close = open === "{" ? "}" : "]";
    const end = candidate.lastIndexOf(close);
    if (end <= start) throw new ModelOutputError("Model returned incomplete JSON");
    try {
      return JSON.parse(candidate.slice(start, end + 1));
    } catch {
      throw new ModelOutputError("Model returned invalid JSON");
    }
  }
}

export interface JsonCall<S extends z.ZodType, P extends z.ZodType = S> {
  role: ModelRole;
  /** Schema title; lets logs and test fakes tell the calls apart. */
  name: string;
  system: string;
  /** Data for the model. Untrusted text belongs inside this JSON, never in the system prompt. */
  input: unknown;
  schema: S;
  /** Lenient schema used to parse the answer (e.g. so one malformed list entry does not void the rest). Defaults to schema. */
  accept?: P;
  agentId?: string;
  runId?: string;
  maxOutputTokens?: number;
  signal?: AbortSignal;
}

/** One model call that must return JSON matching the zod schema; anything else throws ModelOutputError. */
export async function generateJson<S extends z.ZodType, P extends z.ZodType = S>(models: ModelGateway, call: JsonCall<S, P>): Promise<z.infer<P>> {
  const res = await models.generate({
    role: call.role,
    system: call.system,
    messages: [{ role: "user", parts: [{ type: "text", text: JSON.stringify(call.input, null, 1) }] }],
    responseSchema: { title: call.name, ...(z.toJSONSchema(call.schema) as Record<string, unknown>) },
    temperature: 0,
    ...(call.maxOutputTokens ? { maxOutputTokens: call.maxOutputTokens } : {}),
    ...(call.agentId ? { agentId: call.agentId } : {}),
    ...(call.runId ? { runId: call.runId } : {}),
    ...(call.signal ? { signal: call.signal } : {}),
  });
  const raw = res.json !== undefined ? res.json : extractJson(res.text);
  const parser: z.ZodType = call.accept ?? call.schema;
  const parsed = parser.safeParse(raw);
  if (!parsed.success) throw new ModelOutputError(`Model output for ${call.name} did not match the schema: ${parsed.error.message.slice(0, 300)}`);
  return parsed.data as z.infer<P>;
}
