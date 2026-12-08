// SKILL.md front matter parsing ported from Hermes Agent agent/skill_utils.py (parse_frontmatter)
// MIT License, Copyright (c) 2025 Nous Research. See THIRD_PARTY_NOTICES.md.
import { createHash } from "node:crypto";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

export interface ParsedSkillFile {
  frontmatter: Record<string, unknown>;
  body: string;
}

/** Fields TeamBot keeps under `metadata.teambot` in the front matter. */
export interface TeamBotFields {
  requiredForTaskTypes: string[];
  requiresTools: string[];
  pinned: boolean;
  triggers: { should: string[]; shouldNot: string[] };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Splits a SKILL.md into front matter and body. A leading BOM (Windows editors) is stripped first,
 * otherwise it defeats the `---` fence check; malformed YAML falls back to `key: value` lines.
 */
export function parseSkillMd(content: string): ParsedSkillFile {
  const text = content.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  if (!text.startsWith("---")) return { frontmatter: {}, body: text };
  const end = /\n---[ \t]*(?:\n|$)/.exec(text.slice(3));
  if (!end) return { frontmatter: {}, body: text };
  const yamlText = text.slice(3, end.index + 3);
  const body = text.slice(end.index + 3 + end[0].length).replace(/^\n+/, "");
  let frontmatter: Record<string, unknown> = {};
  try {
    const parsed: unknown = parseYaml(yamlText);
    if (isRecord(parsed)) frontmatter = parsed;
  } catch {
    for (const line of yamlText.split("\n")) {
      const i = line.indexOf(":");
      if (i > 0) frontmatter[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  return { frontmatter, body };
}

export function composeSkillMd(frontmatter: Record<string, unknown>, body: string): string {
  return `---\n${stringifyYaml(frontmatter, { lineWidth: 0 })}---\n\n${body.replace(/^\n+/, "").replace(/\s*$/, "")}\n`;
}

const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : typeof v === "string" && v.trim() ? [v.trim()] : [];

export function teambotFields(frontmatter: Record<string, unknown>): TeamBotFields {
  const metadata = isRecord(frontmatter.metadata) ? frontmatter.metadata : {};
  const tb = isRecord(metadata.teambot) ? metadata.teambot : {};
  const triggers = isRecord(tb.triggers) ? tb.triggers : {};
  return {
    requiredForTaskTypes: strList(tb.requiredForTaskTypes),
    requiresTools: strList(tb.requiresTools),
    pinned: tb.pinned === true,
    triggers: { should: strList(triggers.should), shouldNot: strList(triggers.shouldNot) },
  };
}

/** Writes TeamBot fields back under metadata.teambot, leaving every other front matter key alone. */
export function withTeambotFields(frontmatter: Record<string, unknown>, fields: Partial<TeamBotFields>): Record<string, unknown> {
  const metadata = isRecord(frontmatter.metadata) ? { ...frontmatter.metadata } : {};
  const tb = isRecord(metadata.teambot) ? { ...metadata.teambot } : {};
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) tb[k] = v;
  metadata.teambot = tb;
  return { ...frontmatter, metadata };
}

/** Agent Skills names: lowercase letters, digits and single hyphens, at most 64 characters. */
export function toSkillId(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

export const sha256 = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");

export function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}
