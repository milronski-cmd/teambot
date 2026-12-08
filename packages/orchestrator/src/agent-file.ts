import { AgentDefinition } from "@teambot/contracts";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export const AGENT_FILE_SUFFIX = ".agent.md";

const FRONT_MATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/;

/** Splits a definition file into its YAML front matter (as an object) and the Markdown body. */
export function splitAgentFile(text: string): { data: Record<string, unknown>; body: string } {
  const m = FRONT_MATTER.exec(text.replace(/^﻿/, ""));
  if (!m) return { data: {}, body: text.trim() };
  const data = parseYaml(m[1] ?? "") as unknown;
  if (data !== null && (typeof data !== "object" || Array.isArray(data))) throw new Error("front matter is not a mapping");
  return { data: (data ?? {}) as Record<string, unknown>, body: (m[2] ?? "").replace(/\r\n/g, "\n").trim() };
}

/**
 * Raw fields of a definition file, before ids/timestamps/model are filled in. Used for templates
 * (which carry no id) and for user-written files.
 */
export function readAgentFields(text: string): Record<string, unknown> {
  const { data, body } = splitAgentFile(text);
  return { ...data, instructions: body || (typeof data.instructions === "string" ? data.instructions : "") };
}

export function parseAgentFile(text: string): AgentDefinition {
  return AgentDefinition.parse(readAgentFields(text));
}

const FIELD_ORDER = [
  "id", "slug", "name", "role", "description", "isChiefOfStaff", "teamId", "reportsTo", "language", "autonomy",
  "model", "criticModel", "skills", "access", "budget", "avatar", "color", "enabled", "createdAt", "updatedAt",
];

export function serializeAgentFile(agent: AgentDefinition): string {
  const valid = AgentDefinition.parse(agent);
  const { instructions, ...rest } = valid;
  const ordered: Record<string, unknown> = {};
  for (const key of FIELD_ORDER) if ((rest as Record<string, unknown>)[key] !== undefined) ordered[key] = (rest as Record<string, unknown>)[key];
  for (const [key, value] of Object.entries(rest)) if (!(key in ordered) && value !== undefined) ordered[key] = value;
  return `---\n${stringifyYaml(ordered, { lineWidth: 0 }).trimEnd()}\n---\n\n${instructions.trim()}\n`;
}
