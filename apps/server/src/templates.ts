import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { TemplateCatalog } from "./services.ts";

/** Top-level `key: value` pairs of a YAML front matter block (enough for name/description). */
export function frontMatter(text: string): Record<string, string> {
  const m = text.match(/^﻿?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!m) return {};
  const out: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;
    let v = kv[2]!.trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[kv[1]!] = v;
  }
  return out;
}

export function stripFrontMatter(text: string): string {
  return text.replace(/^﻿?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "");
}

/** Reads templates/agents/*.agent.md on every call (templates are few; edits show up without restart). */
export function createTemplateCatalog(deps: { dir: string }): TemplateCatalog {
  return {
    list() {
      if (!existsSync(deps.dir)) return [];
      return readdirSync(deps.dir)
        .filter((f) => f.endsWith(".agent.md"))
        .map((f) => {
          const fm = frontMatter(readFileSync(join(deps.dir, f), "utf8"));
          const slug = f.slice(0, -".agent.md".length);
          return { slug, name: fm.name ?? slug, description: fm.description ?? "" };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
    },
  };
}
