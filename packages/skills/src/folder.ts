// contentDigest ported from Hermes Agent tools/skills_guard.py (_content_digest)
// (MIT License, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, normalize, relative, resolve, sep } from "node:path";
import { removeTree } from "@teambot/store";
import { sha256 } from "./frontmatter.ts";
import { LIMITS } from "./scanner.ts";

const SKIP = new Set([".git", "node_modules"]);

/**
 * Canonical content digest over (POSIX relative path, bytes) ordered by path string (not locale/case-folded).
 * Symlinks are hashed by their target text and never followed: this runs before the scan, and a link to a
 * drive root would otherwise walk (and read) the whole drive.
 */
export function contentDigest(dir: string): string {
  const files: { rel: string; link: boolean }[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (SKIP.has(name)) continue;
      const full = join(d, name);
      const st = lstatSync(full);
      const rel = relative(dir, full).split(sep).join("/");
      if (st.isSymbolicLink()) files.push({ rel, link: true });
      else if (st.isDirectory()) walk(full);
      else files.push({ rel, link: false });
    }
  };
  walk(dir);
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const parts: Buffer[] = [];
  for (const f of files) {
    const full = join(dir, f.rel);
    parts.push(Buffer.from(`${f.rel}\0`), f.link ? Buffer.from(`symlink:${readlinkSync(full)}`) : readFileSync(full));
  }
  return sha256(Buffer.concat(parts));
}

/** Resolves a stored relative path inside `root`; throws for paths that would leave it. */
export function safeJoin(root: string, rel: string): string {
  const base = resolve(root);
  const target = resolve(base, normalize(rel));
  if (target === base || !target.startsWith(base + sep)) throw new Error(`Unsafe path in skill package: ${rel}`);
  return target;
}

/**
 * Every regular file of a skill folder except its SKILL.md, keyed by POSIX path. Links are skipped. undefined when
 * the folder is over the scanner's size limits: such a folder is not snapshotted into the version history.
 */
export function readSupportFiles(dir: string): Map<string, Buffer> | undefined {
  const out = new Map<string, Buffer>();
  let total = 0;
  const walk = (d: string): boolean => {
    for (const name of readdirSync(d).sort()) {
      if (SKIP.has(name)) continue;
      const full = join(d, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (!walk(full)) return false;
        continue;
      }
      const rel = relative(dir, full).split(sep).join("/");
      if (rel === "SKILL.md") continue;
      total += st.size;
      if (out.size >= LIMITS.maxFiles || total > LIMITS.maxTotalKb * 1024) return false;
      out.set(rel, readFileSync(full));
    }
    return true;
  };
  return existsSync(dir) && walk(dir) ? out : undefined;
}

/**
 * Makes the folder's support files equal to `files`: writes what differs, deletes regular files that are not in the
 * set (SKILL.md, links and .git are left alone) and removes folders that became empty.
 */
export function syncSupportFiles(dir: string, files: Map<string, Buffer>): void {
  for (const [rel, content] of files) {
    const target = safeJoin(dir, rel);
    const st = existsSync(target) ? lstatSync(target) : undefined;
    if (st?.isSymbolicLink() || st?.isDirectory()) removeTree(target);
    else if (st && readFileSync(target).equals(content)) continue;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  const prune = (d: string) => {
    for (const name of readdirSync(d)) {
      if (SKIP.has(name)) continue;
      const full = join(d, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      const rel = relative(dir, full).split(sep).join("/");
      if (st.isDirectory()) {
        prune(full);
        if (!readdirSync(full).length) rmdirSync(full);
      } else if (rel !== "SKILL.md" && !files.has(rel)) rmSync(full, { force: true });
    }
  };
  if (existsSync(dir)) prune(dir);
}
