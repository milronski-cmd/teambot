import type { z } from "zod";

/** Candidate JSON texts in a model answer: fenced ```json blocks (last first), then the last balanced {...}. */
function jsonCandidates(text: string): string[] {
  const out: string[] = [];
  const fence = /```(?:json)?\s*\n([\s\S]*?)```/g;
  const fenced: string[] = [];
  for (let m = fence.exec(text); m; m = fence.exec(text)) if (m[1]) fenced.push(m[1].trim());
  out.push(...fenced.reverse());
  const end = text.lastIndexOf("}");
  if (end >= 0) {
    let depth = 0;
    let inString = false;
    for (let i = end; i >= 0; i--) {
      const ch = text[i];
      if (ch === '"' && text[i - 1] !== "\\") inString = !inString;
      if (inString) continue;
      if (ch === "}") depth++;
      else if (ch === "{" && --depth === 0) {
        out.push(text.slice(i, end + 1));
        break;
      }
    }
  }
  const trimmed = text.trim();
  if (trimmed.startsWith("{")) out.push(trimmed);
  return out;
}

/** Parses the structured part of an agent's answer; undefined when there is none that validates. */
export function parseStructured<S extends z.ZodType>(text: string, schema: S): z.infer<S> | undefined {
  for (const candidate of jsonCandidates(text)) {
    try {
      const res = schema.safeParse(JSON.parse(candidate));
      if (res.success) return res.data;
    } catch {
      // not JSON; try the next candidate
    }
  }
  return undefined;
}

/** The answer without its trailing JSON block, for showing to people. */
export function proseOf(text: string): string {
  return text.replace(/```(?:json)?\s*\n[\s\S]*?```\s*$/g, "").trim();
}

export function hashOf(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return (h >>> 0).toString(16);
}
