// Page-change detection (hash the fetched text, stay silent while unchanged, report a diff on change) ports the design
// of Hermes Agent cron/monitor.py (MIT, Copyright (c) 2025 Nous Research).
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parse as parseHtml } from "node-html-parser";
import type { FetchLike } from "./types.ts";

export interface FeedItem {
  id: string;
  title: string;
  link?: string;
  published?: string;
}

const MAX_BODY = 2 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 30_000;

export async function fetchText(fetchFn: FetchLike, url: string, signal?: AbortSignal): Promise<string> {
  if (!/^https?:\/\//i.test(url)) throw new Error(`only http(s) urls can be watched: ${url}`);
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const res = await fetchFn(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: { "user-agent": "TeamBot-watcher" } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const text = await res.text();
  return text.length > MAX_BODY ? text.slice(0, MAX_BODY) : text;
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

function decode(s: string): string {
  const cdata = s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return cdata
    .replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .trim();
}

function tag(block: string, name: string): string | undefined {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, "i").exec(block);
  return m?.[1] !== undefined ? decode(m[1]) : undefined;
}

/** RSS 2.0 / RSS 1.0 / Atom items, newest first as the feed lists them. */
export function parseFeed(xml: string): FeedItem[] {
  const items: FeedItem[] = [];
  for (const m of xml.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/gi)) {
    const block = m[0];
    const title = tag(block, "title") ?? "";
    const atomLink = /<link\b[^>]*?href=["']([^"']+)["'][^>]*>/i.exec(block)?.[1];
    const link = tag(block, "link") || (atomLink ? decode(atomLink) : undefined);
    const id = tag(block, "guid") || tag(block, "id") || link || title;
    if (!id) continue;
    const published = tag(block, "pubDate") || tag(block, "published") || tag(block, "updated") || tag(block, "dc:date");
    const item: FeedItem = { id, title };
    if (link) item.link = link;
    if (published) item.published = published;
    items.push(item);
  }
  return items;
}

/** Visible text of a page, or of the elements matching `selector`, with whitespace collapsed. */
export function pageText(html: string, selector?: string): string {
  const root = parseHtml(html, { blockTextElements: { script: false, style: false, noscript: false, pre: true } });
  const nodes = selector ? root.querySelectorAll(selector) : [root.querySelector("body") ?? root];
  return nodes
    .map((n) => n.structuredText)
    .join("\n")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Lines in `after` that are not in `before` and the reverse, capped. */
export function lineDiff(before: string, after: string, cap = 40): { added: string[]; removed: string[] } {
  const a = new Set(before.split("\n"));
  const b = new Set(after.split("\n"));
  return { added: [...b].filter((l) => !a.has(l)).slice(0, cap), removed: [...a].filter((l) => !b.has(l)).slice(0, cap) };
}

export type FolderSnapshot = Record<string, string>;
export interface FolderChange {
  file: string;
  change: "added" | "removed" | "modified";
}

const MAX_FILES = 5000;
const SKIP_DIRS = new Set([".git", "node_modules"]);

/** Relative path -> "mtimeMs:size" for up to 5000 files. */
export function snapshotFolder(dir: string): FolderSnapshot {
  const out: FolderSnapshot = {};
  let count = 0;
  const walk = (d: string) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (count >= MAX_FILES) return;
      const full = join(d, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(full);
      } else if (e.isFile()) {
        try {
          const st = statSync(full);
          out[relative(dir, full).replaceAll("\\", "/")] = `${Math.floor(st.mtimeMs)}:${st.size}`;
          count++;
        } catch {
          // removed between readdir and stat
        }
      }
    }
  };
  walk(dir);
  return out;
}

export function diffSnapshots(before: FolderSnapshot, after: FolderSnapshot, cap = 100): FolderChange[] {
  const changes: FolderChange[] = [];
  for (const [file, sig] of Object.entries(after)) {
    if (!(file in before)) changes.push({ file, change: "added" });
    else if (before[file] !== sig) changes.push({ file, change: "modified" });
  }
  for (const file of Object.keys(before)) if (!(file in after)) changes.push({ file, change: "removed" });
  return changes.slice(0, cap);
}
