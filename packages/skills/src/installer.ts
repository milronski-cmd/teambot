// skills.sh and ClawHub resolution ported from Hermes Agent tools/skills_hub_skillssh.py and
// tools/skills_hub_clawhub.py (MIT License, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md.
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { SkillMeta } from "@teambot/contracts";
import { contentDigest, safeJoin } from "./folder.ts";
import { sha256 } from "./frontmatter.ts";
import { LIMITS } from "./scanner.ts";
import { isZip, readZip, skillFilesFromArchive, ZipError } from "./zip.ts";

export type InstallKind = "github" | "url" | "file";
export type SourceKind = SkillMeta["source"]["kind"];
export type Fail = (code: string, status: number, vars?: Record<string, string | number>) => never;

export interface Fetched {
  /** Where the skill folder was staged (contains SKILL.md). */
  dir: string;
  /** Commit SHA (github, skills.sh), "<version>@sha256:<digest>" (ClawHub) or content hash (url/file). */
  pin: string;
  url: string;
  kind: SourceKind;
  /** owner/repo for GitHub-backed sources. */
  repo?: string;
  /** The source is already installed at this pin; nothing was downloaded. */
  unchanged?: boolean;
}

export interface FetchOptions {
  fetch: typeof fetch;
  fail: Fail;
  githubToken?: () => string | undefined | Promise<string | undefined>;
  /** Called with the source URL and pin before files are downloaded; true skips the download. */
  isCurrent?: (url: string, pin: string) => boolean;
}

export interface GithubRef {
  owner: string;
  repo: string;
  path: string;
  ref: string;
}

/** Accepts `owner/repo[/path][@ref]` and `https://github.com/owner/repo[/tree/<ref>/<path>]`. */
export function parseGithubRef(input: string): GithubRef | undefined {
  let s = input.trim().replace(/\.git$/, "");
  const url = /^https?:\/\/github\.com\/([^/]+)\/([^/#?]+)(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*))?)?/.exec(s);
  if (url) return { owner: url[1]!, repo: url[2]!, ref: url[3] ?? "HEAD", path: (url[4] ?? "").replace(/\/?SKILL\.md$/, "").replace(/\/+$/, "") };
  if (/^[a-z]+:\/\//i.test(s)) return undefined;
  let ref = "HEAD";
  const at = s.lastIndexOf("@");
  if (at > 0) {
    ref = s.slice(at + 1);
    s = s.slice(0, at);
  }
  const parts = s.split("/").filter(Boolean);
  if (parts.length < 2) return undefined;
  return { owner: parts[0]!, repo: parts[1]!, path: parts.slice(2).join("/").replace(/\/?SKILL\.md$/, ""), ref };
}

/** `https://skills.sh/<owner>/<repo>/<skill>` (also `/skills/...`, `skills-sh/...`, `skills.sh/...`). */
export function parseSkillsShRef(input: string): { owner: string; repo: string; skill: string } | undefined {
  const s = input.trim();
  const m = /^(?:https?:\/\/(?:www\.)?skills\.sh\/(?:skills\/)?|skills[-.]sh\/)([^/?#\s]+)\/([^/?#\s]+)\/([^?#\s]+?)\/?(?:[?#].*)?$/i.exec(s);
  if (!m) return undefined;
  return { owner: m[1]!, repo: m[2]!, skill: m[3]! };
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** `https://clawhub.ai/<owner>/skills/<slug>`, `https://clawhub.ai/skills/<slug>`, `clawhub/<slug>`, `clawhub/@owner/slug`. */
export function parseClawHubRef(input: string): { slug: string; owner?: string } | undefined {
  const s = input.trim();
  let parts: string[];
  const url = /^https?:\/\/(?:www\.)?clawhub\.ai\/([^?#]*)/i.exec(s);
  if (url) parts = url[1]!.split("/").filter(Boolean);
  else if (/^clawhub\//i.test(s)) parts = s.slice("clawhub/".length).split("/").filter(Boolean);
  else return undefined;
  let owner: string | undefined;
  let slug: string | undefined;
  if (parts.length === 1) slug = parts[0];
  else if (parts.length === 2 && parts[0] === "skills") slug = parts[1];
  else if (parts.length === 2 && parts[0]!.startsWith("@")) [owner, slug] = [parts[0]!.slice(1), parts[1]];
  else if (parts.length === 3 && parts[1] === "skills") [owner, slug] = [parts[0]!.replace(/^@/, ""), parts[2]];
  if (!slug || !SLUG.test(slug) || (owner !== undefined && !SLUG.test(owner))) return undefined;
  return { slug, ...(owner ? { owner } : {}) };
}

const FETCH_TIMEOUT_MS = 30_000;
const CLAWHUB_API = "https://clawhub.ai/api/v1";
const SKILLS_SH_API = "https://skills.sh/api/search";
const MAX_ARCHIVE_BYTES = 25 * 1024 * 1024;
const ZIP_LIMITS = { maxEntries: LIMITS.maxFiles * 2, maxTotalBytes: LIMITS.maxTotalKb * 1024 * 2, maxFileBytes: LIMITS.maxFileKb * 1024 * 4 };
/** Standard skill folders tried before searching the repo tree (skills.sh repos). */
const STANDARD_BASES = ["", "skills/", ".agents/skills/", ".claude/skills/"];
const GITHUB_HOSTS = new Set(["api.github.com", "raw.githubusercontent.com"]);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

async function request(o: FetchOptions, url: string, accept: string): Promise<Response> {
  const headers: Record<string, string> = { accept, "user-agent": "teambot-skills" };
  if (o.githubToken && GITHUB_HOSTS.has(new URL(url).hostname)) {
    const token = await o.githubToken();
    if (token) headers.authorization = `Bearer ${token}`;
  }
  let res: Response;
  try {
    res = await o.fetch(url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    return o.fail("source-unavailable", 424, { source: url, detail: (err as Error).message });
  }
  if (res.status === 404) return o.fail("source-not-found", 404, { source: url });
  if (res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0")) return o.fail("source-rate-limited", 429, { source: url });
  if (!res.ok) return o.fail("source-unavailable", 424, { source: url, detail: String(res.status) });
  return res;
}

async function getJson(o: FetchOptions, url: string): Promise<unknown> {
  const res = await request(o, url, "application/json, application/vnd.github+json");
  try {
    return await res.json();
  } catch {
    return o.fail("source-unavailable", 424, { source: url, detail: "invalid JSON" });
  }
}

async function getBytes(o: FetchOptions, url: string, maxBytes: number): Promise<Uint8Array> {
  const res = await request(o, url, "*/*");
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) return o.fail("skill-package-too-large", 413, { source: url });
  const buf = new Uint8Array(await res.arrayBuffer());
  if (buf.byteLength > maxBytes) return o.fail("skill-package-too-large", 413, { source: url });
  return buf;
}

function writeFiles(o: FetchOptions, staging: string, files: Map<string, Buffer>): void {
  for (const [rel, data] of files) {
    let target: string;
    try {
      target = safeJoin(staging, rel);
    } catch {
      return o.fail("unsafe-path", 400, { path: rel });
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, data);
  }
}

function unzipSkill(o: FetchOptions, bytes: Uint8Array, staging: string, source: string): void {
  let files: Map<string, Buffer>;
  try {
    files = readZip(Buffer.from(bytes), ZIP_LIMITS);
  } catch (err) {
    if (!(err instanceof ZipError)) throw err;
    if (err.reason === "unsafe-path") return o.fail("unsafe-path", 400, { path: err.message });
    if (err.reason === "too-large") return o.fail("skill-package-too-large", 413, { source });
    return o.fail("unsupported-archive", 400, { source, detail: err.message });
  }
  const skill = skillFilesFromArchive(files);
  if (!skill) return o.fail("no-skill-md", 400, { source });
  writeFiles(o, staging, skill);
}

/** GitHub folder (or repo root) → staging, pinned to the resolved commit. `paths` are candidate skill folders. */
async function fetchGithub(o: FetchOptions, gh: GithubRef, staging: string, paths: string[], token?: string): Promise<{ pin: string; path: string; unchanged?: boolean }> {
  const api = `https://api.github.com/repos/${encodeURIComponent(gh.owner)}/${encodeURIComponent(gh.repo)}`;
  const commit = await getJson(o, `${api}/commits/${encodeURIComponent(gh.ref)}`);
  const sha = isRecord(commit) ? str(commit.sha) : undefined;
  if (!sha || !/^[0-9a-f]{40}$/.test(sha)) return o.fail("source-unavailable", 424, { source: `${gh.owner}/${gh.repo}@${gh.ref}`, detail: "no commit to pin" });
  const tree = await getJson(o, `${api}/git/trees/${sha}?recursive=1`);
  const entries = (isRecord(tree) && Array.isArray(tree.tree) ? tree.tree : []).filter(
    (e): e is { path: string; type: string; size?: number } => isRecord(e) && typeof e.path === "string" && e.type === "blob",
  );
  const has = new Set(entries.map((e) => e.path));
  const skillMd = (p: string) => (p ? `${p}/SKILL.md` : "SKILL.md");
  let path = paths.find((p) => has.has(skillMd(p)));
  if (path === undefined && token) {
    const t = token.toLowerCase().replace(/_/g, "-");
    path = entries.map((e) => e.path).filter((p) => p.endsWith("/SKILL.md")).map((p) => p.slice(0, -"/SKILL.md".length))
      .sort((a, b) => a.split("/").length - b.split("/").length).find((dir) => basename(dir).toLowerCase().replace(/_/g, "-") === t);
  }
  if (path === undefined) return o.fail("no-skill-md", 400, { source: `${gh.owner}/${gh.repo}/${paths[0] ?? ""}` });
  const url = `https://github.com/${gh.owner}/${gh.repo}${path ? `/${path}` : ""}`;
  if (o.isCurrent?.(url, sha)) return { pin: sha, path, unchanged: true };
  const prefix = path ? `${path}/` : "";
  const files = prefix
    ? entries.filter((e) => e.path.startsWith(prefix))
    : entries.filter((e) => !e.path.includes("/") || /^(?:references|scripts|assets|templates)\//.test(e.path));
  if (files.length > LIMITS.maxFiles * 2) return o.fail("skill-package-too-large", 413, { source: url });
  const total = files.reduce((sum, e) => sum + (e.size ?? 0), 0);
  if (total > LIMITS.maxTotalKb * 1024 * 2) return o.fail("skill-package-too-large", 413, { source: url });
  const out = new Map<string, Buffer>();
  for (const e of files) {
    if ((e.size ?? 0) > ZIP_LIMITS.maxFileBytes) return o.fail("skill-package-too-large", 413, { source: e.path });
    const raw = `https://raw.githubusercontent.com/${gh.owner}/${gh.repo}/${sha}/${e.path.split("/").map(encodeURIComponent).join("/")}`;
    out.set(e.path.slice(prefix.length), Buffer.from(await getBytes(o, raw, ZIP_LIMITS.maxFileBytes)));
  }
  writeFiles(o, staging, out);
  return { pin: sha, path };
}

function coerceClawHub(data: unknown): Record<string, unknown> | undefined {
  if (!isRecord(data)) return undefined;
  if (!isRecord(data.skill)) return data;
  return { ...data.skill, ...(data.latestVersion !== undefined ? { latestVersion: data.latestVersion } : {}), ...(data.owner !== undefined ? { owner: data.owner } : {}) };
}

const clawOwner = (d: Record<string, unknown> | undefined): string | undefined => {
  const o = d?.owner;
  return str(isRecord(o) ? o.handle : o)?.trim();
};

async function fetchClawHub(o: FetchOptions, ref: { slug: string; owner?: string }, staging: string): Promise<{ pin: string; url: string; unchanged?: boolean }> {
  const q = (extra: Record<string, string> = {}) => {
    const p = new URLSearchParams({ ...extra, ...(ref.owner ? { owner: ref.owner } : {}) }).toString();
    return p ? `?${p}` : "";
  };
  const detail = coerceClawHub(await getJson(o, `${CLAWHUB_API}/skills/${encodeURIComponent(ref.slug)}${q()}`));
  const actual = clawOwner(detail);
  if (!detail || (ref.owner && actual && actual.toLowerCase() !== ref.owner.toLowerCase())) return o.fail("source-not-found", 404, { source: `clawhub/${ref.slug}` });
  const owner = ref.owner ?? actual;
  const latest = detail.latestVersion;
  const tags = detail.tags;
  let version = str(isRecord(latest) ? latest.version : undefined) ?? str(isRecord(tags) ? tags.latest : undefined);
  if (!version) {
    const list = await getJson(o, `${CLAWHUB_API}/skills/${encodeURIComponent(ref.slug)}/versions${q()}`);
    const items = isRecord(list) ? list.items : list;
    version = Array.isArray(items) && isRecord(items[0]) ? str(items[0].version) : undefined;
  }
  if (!version) return o.fail("source-unavailable", 424, { source: `clawhub/${ref.slug}`, detail: "no version" });
  const url = `https://clawhub.ai/${owner ? `${owner}/` : ""}skills/${ref.slug}`;
  if (o.isCurrent?.(url, `${version}@`)) return { pin: version, url, unchanged: true };
  const zip = await getBytes(o, `${CLAWHUB_API}/download${q({ slug: ref.slug, version })}`, MAX_ARCHIVE_BYTES);
  if (isZip(zip)) unzipSkill(o, zip, staging, url);
  if (!existsSync(join(staging, "SKILL.md"))) {
    const v = await getJson(o, `${CLAWHUB_API}/skills/${encodeURIComponent(ref.slug)}/versions/${encodeURIComponent(version)}${q()}`);
    const files = new Map<string, Buffer>();
    const list = isRecord(v) ? (v.files ?? (isRecord(v.version) ? v.version.files : undefined)) : undefined;
    if (isRecord(list)) for (const [k, c] of Object.entries(list)) if (typeof c === "string") files.set(k, Buffer.from(c));
    if (Array.isArray(list)) for (const f of list) if (isRecord(f) && str(f.path ?? f.name) && typeof f.content === "string") files.set(str(f.path ?? f.name)!, Buffer.from(f.content));
    if (!files.has("SKILL.md")) return o.fail("no-skill-md", 400, { source: url });
    writeFiles(o, staging, files);
  }
  return { pin: `${version}@sha256:${contentDigest(staging)}`, url };
}

export async function fetchSkill(source: { kind: InstallKind; ref: string }, staging: string, o: FetchOptions): Promise<Fetched> {
  mkdirSync(staging, { recursive: true });
  const ref = source.ref.trim();
  if (source.kind === "file") {
    const p = resolve(ref);
    if (!existsSync(p)) return o.fail("source-not-found", 404, { source: ref });
    const st = statSync(p);
    if (st.isDirectory()) {
      if (!existsSync(join(p, "SKILL.md"))) return o.fail("no-skill-md", 400, { source: ref });
      cpSync(p, staging, { recursive: true, filter: (src) => !/[\\/](?:\.git|node_modules)(?:[\\/]|$)/.test(src.slice(p.length)) });
    } else {
      if (st.size > MAX_ARCHIVE_BYTES) return o.fail("skill-package-too-large", 413, { source: ref });
      const bytes = readFileSync(p);
      if (isZip(bytes)) unzipSkill(o, bytes, staging, ref);
      else if (p.toLowerCase().endsWith(".md")) writeFileSync(join(staging, "SKILL.md"), bytes);
      else return o.fail("not-a-skill-file", 400, { source: ref });
    }
    return { dir: staging, pin: `sha256:${contentDigest(staging)}`, url: p, kind: "file" };
  }
  if (source.kind === "url") {
    const sh = parseSkillsShRef(ref);
    if (sh) {
      const gh = { owner: sh.owner, repo: sh.repo, ref: "HEAD", path: "" };
      const url = `https://skills.sh/${sh.owner}/${sh.repo}/${sh.skill}`;
      // The record keeps the skills.sh URL, so that is what "already installed at this commit" is checked against.
      const viaPage: FetchOptions = { ...o, ...(o.isCurrent ? { isCurrent: (_github: string, pin: string) => o.isCurrent!(url, pin) } : {}) };
      const res = await fetchGithub(viaPage, gh, staging, STANDARD_BASES.map((b) => `${b}${sh.skill}`), sh.skill.split("/").pop());
      return { dir: staging, pin: res.pin, url, kind: "skills.sh", repo: `${sh.owner}/${sh.repo}`, ...(res.unchanged ? { unchanged: true } : {}) };
    }
    const claw = parseClawHubRef(ref);
    if (claw) {
      const res = await fetchClawHub(o, claw, staging);
      return { dir: staging, pin: res.pin, url: res.url, kind: "clawhub", ...(res.unchanged ? { unchanged: true } : {}) };
    }
    if (/^https?:\/\/github\.com\//.test(ref) && !/\/raw\//.test(ref)) return fetchSkill({ kind: "github", ref }, staging, o);
    if (!/^https:\/\//.test(ref)) return o.fail("https-only", 400, { source: ref });
    const bytes = await getBytes(o, ref, MAX_ARCHIVE_BYTES);
    if (isZip(bytes)) unzipSkill(o, bytes, staging, ref);
    else {
      if (bytes.byteLength > ZIP_LIMITS.maxFileBytes) return o.fail("skill-package-too-large", 413, { source: ref });
      writeFileSync(join(staging, "SKILL.md"), bytes);
    }
    return { dir: staging, pin: `sha256:${isZip(bytes) ? contentDigest(staging) : sha256(bytes)}`, url: ref, kind: "url" };
  }
  const gh = parseGithubRef(ref);
  if (!gh) return o.fail("invalid-source", 400, { source: ref });
  const res = await fetchGithub(o, gh, staging, [gh.path]);
  const url = `https://github.com/${gh.owner}/${gh.repo}${res.path ? `/${res.path}` : ""}`;
  return { dir: staging, pin: res.pin, url, kind: "github", repo: `${gh.owner}/${gh.repo}`, ...(res.unchanged ? { unchanged: true } : {}) };
}

export interface CatalogItem {
  catalog: "skills.sh" | "clawhub";
  ref: string;
  name: string;
  description: string;
  installs?: number;
}

/** skills.sh search API: { skills: [{ id: "owner/repo/skill", source, skillId, name, installs }] }. */
export async function searchSkillsSh(o: FetchOptions, query: string, limit: number): Promise<CatalogItem[]> {
  const data = await getJson(o, `${SKILLS_SH_API}?${new URLSearchParams({ q: query, limit: String(limit) })}`);
  const items = isRecord(data) && Array.isArray(data.skills) ? data.skills : [];
  const out: CatalogItem[] = [];
  for (const item of items.slice(0, limit)) {
    if (!isRecord(item)) continue;
    const id = str(item.id) ?? (str(item.source) && str(item.skillId) ? `${str(item.source)}/${str(item.skillId)}` : undefined);
    if (!id || id.split("/").length < 3) continue;
    const [owner, repo] = id.split("/");
    out.push({
      catalog: "skills.sh", ref: `https://skills.sh/${id}`, name: str(item.name) ?? id.split("/").pop()!,
      description: `${owner}/${repo}`, ...(typeof item.installs === "number" ? { installs: item.installs } : {}),
    });
  }
  return out;
}

/** ClawHub listing API: { items: [{ slug, displayName, summary, owner }] } (or a bare list). */
export async function searchClawHub(o: FetchOptions, query: string, limit: number): Promise<CatalogItem[]> {
  const data = await getJson(o, `${CLAWHUB_API}/skills?${new URLSearchParams({ search: query, limit: String(limit) })}`);
  const items = isRecord(data) ? data.items : data;
  const out: CatalogItem[] = [];
  for (const raw of Array.isArray(items) ? items.slice(0, limit) : []) {
    const item = coerceClawHub(raw);
    const slug = str(item?.slug);
    if (!item || !slug || !SLUG.test(slug)) continue;
    const owner = clawOwner(item);
    const installs = isRecord(item.stats) ? item.stats.installs : item.installs;
    out.push({
      catalog: "clawhub", ref: `https://clawhub.ai/${owner ? `${owner}/` : ""}skills/${slug}`, name: str(item.displayName) ?? str(item.name) ?? slug,
      description: str(item.summary) ?? str(item.description) ?? "", ...(typeof installs === "number" ? { installs } : {}),
    });
  }
  return out;
}
