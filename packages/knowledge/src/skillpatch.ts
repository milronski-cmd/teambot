import type { SkillEdit } from "./store.ts";

const lf = (s: string) => s.replace(/\r\n?/g, "\n");

/**
 * Applies exact find/replace edits in order. Every `find` must occur exactly once in the text it is applied to, so an
 * edit can never land in the wrong place; returns undefined when one does not (the skill changed, or the model
 * quoted text that is not there) or when nothing changes.
 */
export function applyEdits(body: string, edits: SkillEdit[]): string | undefined {
  if (edits.length === 0) return undefined;
  let text = lf(body);
  for (const e of edits) {
    const find = lf(e.find);
    if (!find.trim()) return undefined;
    const at = text.indexOf(find);
    if (at < 0 || text.indexOf(find, at + 1) >= 0) return undefined;
    text = text.slice(0, at) + lf(e.replace) + text.slice(at + find.length);
  }
  return text === lf(body) ? undefined : text;
}

/** Readable diff of the edits for the person reviewing the proposal. */
export function renderEdits(skillId: string, edits: SkillEdit[]): string {
  const lines = [`--- skill:${skillId}`, `+++ skill:${skillId}`];
  edits.forEach((e, i) => {
    lines.push(`@@ edit ${i + 1} @@`);
    for (const l of lf(e.find).split("\n")) lines.push(`-${l}`);
    if (e.replace !== "") for (const l of lf(e.replace).split("\n")) lines.push(`+${l}`);
  });
  return lines.join("\n");
}

/** Agent Skills name rules: lowercase letters, digits and single hyphens, at most 64 characters. */
export function skillSlug(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/, "");
}

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

export function stripFrontMatter(text: string): string {
  const t = lf(text).replace(/^﻿/, "");
  if (!t.startsWith("---\n")) return t.trim();
  const end = t.indexOf("\n---", 4);
  return end < 0 ? t.trim() : t.slice(end + 4).replace(/^[^\n]*\n?/, "").trim();
}

/** The SKILL.md a new-skill proposal shows the person; parseSkillMd reads it back on approval. */
export function composeSkillMd(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(oneLine(description))}\n---\n\n${body.trim()}\n`;
}

export function parseSkillMd(text: string): { name: string; description: string; body: string } | undefined {
  const t = lf(text);
  const m = /^---\nname: ([a-z0-9-]+)\ndescription: (".*")\n---\n/.exec(t);
  if (!m?.[1] || !m[2]) return undefined;
  let description: unknown;
  try {
    description = JSON.parse(m[2]);
  } catch {
    return undefined;
  }
  const body = t.slice(m[0].length).trim();
  return typeof description === "string" && body ? { name: m[1], description, body } : undefined;
}
