// contentDigest ported from Hermes Agent tools/skills_guard.py (_content_digest)
// (MIT License, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, normalize, relative, resolve, sep } from "node:path";
import { sha256 } from "./frontmatter.ts";
import { LIMITS } from "./scanner.ts";

export type InstallKind = "github" | "url" | "file";

export interface Fetched {
  /** Where the skill folder was staged (contains SKILL.md). */
  dir: string;
  /** Commit SHA (github) or content hash (url/file). */
  pin: string;
  url: string;
  kind: InstallKind;
  /** owner/repo for github sources. */
  repo?: string;
}

export interface GithubRef {
  owner: string;
  repo: string;
  path: string;
  ref: string;
}

/** Accepts `owner/repo[/path][@ref]` and `https://github.com/owner/repo[/tree/<ref>/<path>]`. */
export function parseGithubRef(input: string): GithubRef {
  let s = input.trim().replace(/\.git$/, "");
  const url = /^https?:\/\/github\.com\/([^/]+)\/([^/#?]+)(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*))?)?/.exec(s);
  if (url) return { owner: url[1]!, repo: url[2]!, ref: url[3] ?? "HEAD", path: (url[4] ?? "").replace(/\/?SKILL\.md$/, "").replace(/\/+$/, "") };
  let ref = "HEAD";
  const at = s.lastIndexOf("@");
  if (at > 0) {
    ref = s.slice(at + 1);
    s = s.slice(0, at);
  }
  const parts = s.split("/").filter(Boolean);
  if (parts.length < 2) throw new Error(`Not a GitHub reference: ${input}`);
  return { owner: parts[0]!, repo: parts[1]!, path: parts.slice(2).join("/").replace(/\/?SKILL\.md$/, ""), ref };
}

/** Rejects paths that would leave the staging folder. */
function safeJoin(root: string, rel: string): string {
  const target = resolve(root, normalize(rel));
  if (target !== root && !target.startsWith(root + sep)) throw new Error(`Unsafe path in skill package: ${rel}`);
  return target;
}

/**
 * Canonical content digest over (POSIX relative path, bytes) ordered by path string (not locale/case-folded).
 * Symlinks are hashed by their target text and never followed: this runs before the scan, and a link to a
 * drive root would otherwise walk (and read) the whole drive.
 */
export function contentDigest(dir: string): string {
  const files: { rel: string; link: boolean }[] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      if (name === ".git" || name === "node_modules") continue;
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

const FETCH_TIMEOUT_MS = 30_000;

async function getJson(fetchFn: typeof fetch, url: string): Promise<unknown> {
  const res = await fetchFn(url, { headers: { accept: "application/vnd.github+json", "user-agent": "teambot-skills" }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`GET ${url} failed: ${res.status}`);
  return res.json();
}

async function getBytes(fetchFn: typeof fetch, url: string, maxBytes: number): Promise<Uint8Array> {
  const res = await fetchFn(url, { headers: { "user-agent": "teambot-skills" }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`GET ${url} failed: ${res.status}`);
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) throw new Error(`File too large: ${url}`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) throw new Error(`File too large: ${url}`);
  return buf;
}

export async function fetchSkill(source: { kind: InstallKind; ref: string }, staging: string, fetchFn: typeof fetch): Promise<Fetched> {
  mkdirSync(staging, { recursive: true });
  const maxBytes = LIMITS.maxFileKb * 1024 * 4;
  if (source.kind === "file") {
    const p = resolve(source.ref);
    if (!existsSync(p)) throw new Error(`Not found: ${source.ref}`);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (!existsSync(join(p, "SKILL.md"))) throw new Error(`No SKILL.md in ${source.ref}`);
      cpSync(p, staging, { recursive: true, filter: (src) => !/[\\/](?:\.git|node_modules)(?:[\\/]|$)/.test(src.slice(p.length)) });
    } else {
      if (basename(p).toLowerCase() !== "skill.md" && !p.toLowerCase().endsWith(".md")) throw new Error("A skill file must be a Markdown SKILL.md");
      writeFileSync(join(staging, "SKILL.md"), readFileSync(p));
    }
    return { dir: staging, pin: `sha256:${contentDigest(staging)}`, url: p, kind: "file" };
  }
  if (source.kind === "url") {
    if (/^https?:\/\/github\.com\//.test(source.ref) && !/\/raw\//.test(source.ref)) return fetchSkill({ kind: "github", ref: source.ref }, staging, fetchFn);
    if (!/^https:\/\//.test(source.ref)) throw new Error("Only https:// URLs can be installed");
    const bytes = await getBytes(fetchFn, source.ref, maxBytes);
    writeFileSync(join(staging, "SKILL.md"), bytes);
    return { dir: staging, pin: `sha256:${sha256(bytes)}`, url: source.ref, kind: "url" };
  }
  const gh = parseGithubRef(source.ref);
  const api = `https://api.github.com/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}`;
  const commit = (await getJson(fetchFn, `${api}/commits/${encodeURIComponent(gh.ref)}`)) as { sha?: unknown };
  if (typeof commit.sha !== "string" || !/^[0-9a-f]{40}$/.test(commit.sha)) throw new Error("Could not resolve the commit to pin");
  const sha = commit.sha;
  const tree = (await getJson(fetchFn, `${api}/git/trees/${sha}?recursive=1`)) as { tree?: { path?: string; type?: string; size?: number }[] };
  const prefix = gh.path ? `${gh.path}/` : "";
  const blobs = (tree.tree ?? []).filter((e) => e.type === "blob" && typeof e.path === "string" && (prefix ? e.path.startsWith(prefix) : true));
  const files = prefix ? blobs : blobs.filter((e) => !e.path!.includes("/") || /^(?:references|scripts|assets|templates)\//.test(e.path!));
  if (!files.some((e) => e.path === `${prefix}SKILL.md`)) throw new Error(`No SKILL.md at ${gh.owner}/${gh.repo}/${gh.path}`);
  if (files.length > LIMITS.maxFiles * 2) throw new Error(`Skill has too many files (${files.length})`);
  const totalBytes = files.reduce((sum, e) => sum + (e.size ?? 0), 0);
  if (totalBytes > LIMITS.maxTotalKb * 1024 * 2) throw new Error(`Skill is too large (${Math.round(totalBytes / 1024)} KB)`);
  for (const e of files) {
    if ((e.size ?? 0) > maxBytes) throw new Error(`File too large: ${e.path}`);
    const rel = e.path!.slice(prefix.length);
    const target = safeJoin(staging, rel);
    const raw = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${sha}/${e.path!.split("/").map(encodeURIComponent).join("/")}`;
    const bytes = await getBytes(fetchFn, raw, maxBytes);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  return { dir: staging, pin: sha, url: `https://github.com/${gh.owner}/${gh.repo}${gh.path ? `/${gh.path}` : ""}`, kind: "github", repo: `${gh.owner}/${gh.repo}` };
}
