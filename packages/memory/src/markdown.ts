/*
 * Entry format ported from Hermes Agent tools/memory_tool_store.py (MIT License, Copyright (c) 2025 Nous Research):
 * entries separated by a line holding only "§", BOM-tolerant reads, atomic temp-file + rename writes, and
 * refusing to treat an existing-but-unreadable file as empty. TeamBot adds a trailing id marker per entry
 * so the SQLite mirror can follow hand edits.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { MemoryScope } from "@teambot/contracts";
import { MemoryError } from "./errors.ts";

export const ENTRY_DELIMITER = "\n§\n";
const MARKER = /\s*<!--\s*(mem_[A-Za-z0-9]+)\s*-->\s*$/;
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;

export interface MdEntry {
  id?: string;
  content: string;
}

/**
 * Which Markdown file a profile/core item lives in, relative to the memory dir ("/"-separated). A private or team
 * scope without its id is refused: falling back to the shared MEMORY.md would show it to every agent.
 */
export function fileFor(kind: "profile" | "core", scope: MemoryScope): string {
  if (kind === "profile") return "USER.md";
  if (scope.level === "private") return `agents/${safeId(scope.agentId, "agentId")}/MEMORY.md`;
  if (scope.level === "team") return `teams/${safeId(scope.teamId, "teamId")}/MEMORY.md`;
  return "MEMORY.md";
}

function safeId(id: string | undefined, field: string): string {
  if (!id) throw new MemoryError("invalid", `Core memory with this scope needs scope.${field}.`);
  if (!SAFE_ID.test(id) || WINDOWS_RESERVED.test(id)) throw new MemoryError("invalid", `${field} '${id}' cannot be used as a memory folder name.`);
  return id;
}

/** The scope a file's entries belong to (inverse of fileFor). */
export function scopeForFile(rel: string): { kind: "profile" | "core"; scope: MemoryScope } {
  const parts = rel.split(/[\\/]/);
  if (parts.length === 1 && parts[0] === "USER.md") return { kind: "profile", scope: { level: "global" } };
  if (parts.length === 3 && parts[0] === "agents") return { kind: "core", scope: { level: "private", agentId: parts[1]! } };
  if (parts.length === 3 && parts[0] === "teams") return { kind: "core", scope: { level: "team", teamId: parts[1]! } };
  return { kind: "core", scope: { level: "global" } };
}

export function parseEntries(raw: string): MdEntry[] {
  const text = raw.replace(/^﻿/, "").replace(/\r\n/g, "\n");
  return text
    .split(/\n[ \t]*§[ \t]*\n/)
    .map((chunk) => chunk.trim())
    .filter(Boolean)
    .map((chunk) => {
      const m = MARKER.exec(chunk);
      const content = (m ? chunk.slice(0, m.index) : chunk).trim();
      return m ? { id: m[1]!, content } : { content };
    })
    .filter((e) => e.content.length > 0);
}

export function renderEntries(entries: { id: string; content: string }[]): string {
  if (entries.length === 0) return "";
  return entries.map((e) => `${e.content.trim()} <!-- ${e.id} -->`).join(ENTRY_DELIMITER) + "\n";
}

/** Char count of the entries as the model sees them (markers excluded), Hermes-style. */
export function charCount(contents: string[]): number {
  return contents.length === 0 ? 0 : contents.join(ENTRY_DELIMITER).length;
}

export type ReadResult = { ok: true; raw: string; exists: boolean } | { ok: false };

/** An existing file that cannot be read is reported as such, never as empty (saving would wipe it). */
export function readFileChecked(path: string): ReadResult {
  if (!existsSync(path)) return { ok: true, raw: "", exists: false };
  try {
    const buf = readFileSync(path);
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return { ok: true, raw, exists: true };
  } catch {
    return { ok: false };
  }
}

export function fileStamp(path: string): string | undefined {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return undefined;
  }
}

export const absPath = (dir: string, rel: string): string => join(dir, ...rel.split("/"));

/** Windows: an editor, indexer or virus scanner holding the target briefly makes rename fail with EPERM/EBUSY. */
const RETRYABLE = new Set(["EPERM", "EACCES", "EBUSY"]);

export function writeFileAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.mem_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2)}.tmp`);
  try {
    writeFileSync(tmp, content, "utf8");
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, path);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code ?? "";
        if (attempt >= 4 || !RETRYABLE.has(code)) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * 2 ** attempt);
      }
    }
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
