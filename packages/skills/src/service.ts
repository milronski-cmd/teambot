// Curation rules and progressive disclosure ported from Hermes Agent agent/curator.py, tools/skill_usage.py and
// tools/skills_tool.py (MIT License, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, watch as watchFolder, writeFileSync } from "node:fs";
import { basename, join, normalize, relative, resolve, sep } from "node:path";
import { z } from "zod";
import {
  isPersonActor, newId, nowIso, ServiceError, SkillFeedback, SkillMeta, systemClock,
  type AgentDefinition, type CreateSkillInput, type Run, type RunOutcome, type SkillAction, type SkillOffer, type SkillScanReport,
  type SkillStats, type SkillVersionState, type Trust,
} from "@teambot/contracts";
import { unifiedDiff } from "./diff.ts";
import { contentDigest, readSupportFiles, syncSupportFiles } from "./folder.ts";
import { composeSkillMd, parseSkillMd, sha256, str, teambotFields, toSkillId, withTeambotFields } from "./frontmatter.ts";
import { fetchSkill, searchClawHub, searchSkillsSh, type Fail, type FetchOptions, type InstallKind } from "./installer.ts";
import { KeyedLock } from "./lock.ts";
import { chunkText, cosine, EmbeddingRouter, lexicalRank, type RankDoc } from "./router.ts";
import { introducedFindings, report, scanBytes, scanDir, verdictOf } from "./scanner.ts";
import { migrate, type ProposalRow, type VersionRow, type VersionStatus } from "./store.ts";
import { DEFAULT_BUILTIN_DIR, DEFAULT_PROMPTS_DIR, Messages, Prompts, sections } from "./text.ts";
import {
  DEFAULT_OPTIONS, type CandidateReport, type CatalogHit, type CurationProposal, type MetaPatch, type SkillServiceDeps,
  type TeamBotSkillService, type TriggerEvalReport, type TriggerEvalResult,
} from "./types.ts";

type Finding = SkillScanReport["findings"][number];
type Vars = Record<string, string | number>;

interface SkillRecord {
  id: string;
  dir: string;
  origin: "builtin" | "home";
  source: SkillMeta["source"];
  trust: Trust;
  /** Hash of the SKILL.md last read from or written to disk. */
  contentHash: string;
  /** Digest of the whole folder last read from or written to disk (support files included). */
  folderHash?: string;
  /** Digest of the built-in folder this home copy was made from (or whose update was last offered). */
  builtinBase?: string;
  overrides: MetaPatch;
  /** Set when this skill was merged into another; loads and offers follow it. */
  supersededBy?: string;
  probation?: { version: string; since: string; baselineRate: number; previousVersion: string };
  createdAt: string;
  meta: SkillMeta;
}

const SUPPORT_DIRS = ["references", "scripts", "assets", "templates"];
const NEGATIVE = ["did-not-work", "bad", "outdated"] as const;
const SUCCESS: ReadonlySet<string> = new Set(["succeeded", "nothing-needed"]);
const FAILURE: ReadonlySet<string> = new Set(["failed", "partially"]);
const DAY = 86_400_000;

const pct = (x: number): number => Math.round(x * 100);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Windows cannot create folders with these names. */
const RESERVED_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)$/;
const MAX_REFERENCE_BYTES = 1024 * 1024;
const wordIn = (text: string, id: string): boolean => new RegExp(`(^|[^a-z0-9-])${id.replace(/[-]/g, "\\-")}([^a-z0-9-]|$)`, "i").test(text);
const inSupportDir = (rel: string): boolean => SUPPORT_DIRS.some((d) => rel.startsWith(`${d}/`));

function writeAtomic(file: string, content: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, file);
}

/** Keeps the original front matter text verbatim and swaps only the body. */
function replaceBody(content: string, body: string): string {
  const text = content.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const end = text.startsWith("---") ? /\n---[ \t]*(?:\n|$)/.exec(text.slice(3)) : null;
  const head = end ? text.slice(0, end.index + 3 + end[0].length) : "";
  return `${head}${head ? "\n" : ""}${body.replace(/^\n+/, "").replace(/\s*$/, "")}\n`;
}

/** One-sided two-proportion z statistic for "the shadow succeeds less often than the active version". */
function zWorse(s: { ok: number; total: number }, a: { ok: number; total: number }): number {
  const p = (s.ok + a.ok) / (s.total + a.total);
  const se = Math.sqrt(p * (1 - p) * (1 / s.total + 1 / a.total));
  return se ? (a.ok / a.total - s.ok / s.total) / se : 0;
}

/** Outcome a finished run counts as, read from its report; interrupted runs (restart) say nothing about a skill. */
function outcomeOfRun(run: Run): RunOutcome | "stopped" | undefined {
  if (run.report?.reason === "interrupted") return undefined;
  return run.report?.outcome ?? (run.status === "stopped" ? "stopped" : undefined);
}

export function createSkillService(deps: SkillServiceDeps): TeamBotSkillService {
  const { db, bus, models, notifier } = deps;
  const opts = { ...DEFAULT_OPTIONS, ...deps.options };
  const clock = deps.now ?? systemClock;
  const now = () => clock();
  const iso = () => nowIso(clock);
  const skillsHome = join(deps.home, "skills");
  const builtinDir = deps.builtinDir ?? DEFAULT_BUILTIN_DIR;
  const prompts = new Prompts(deps.promptsDir ?? DEFAULT_PROMPTS_DIR);
  const tables = new Map<string, Messages>();
  const msg = {
    t(key: string, vars?: Record<string, string | number>): string {
      const loc = (typeof deps.locale === "function" ? deps.locale() : deps.locale) ?? "nl";
      let m = tables.get(loc);
      if (!m) tables.set(loc, (m = new Messages(loc)));
      return m.t(key, vars);
    },
  };
  const router = new EmbeddingRouter(db, models, opts.chunkChars);
  const trustedRepos = new Set(opts.trustedRepos.map((r) => r.toLowerCase()));
  const locks = new KeyedLock();
  const stops = new Set<() => void>();
  const embedCache = new Map<string, { key: string; text: string }>();

  const fail: Fail = (code, status, vars = {}) => {
    throw new ServiceError(code, status, msg.t(`error.${code}`, vars));
  };

  migrate(db);
  const records = new Map<string, SkillRecord>();
  for (const row of db.all<{ json: string }>("SELECT json FROM skills")) {
    const rec = JSON.parse(row.json) as SkillRecord;
    records.set(rec.id, rec);
  }

  // ── persistence ──────────────────────────────────────────────────────────────────────
  const save = (rec: SkillRecord) => {
    records.set(rec.id, rec);
    db.run("INSERT INTO skills (id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at", [rec.id, JSON.stringify(rec), iso()]);
  };
  const versionRow = (id: string, version: number) => db.get<VersionRow>("SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?", [id, version]);
  const rowWithStatus = (id: string, status: VersionStatus) => db.get<VersionRow>("SELECT * FROM skill_versions WHERE skill_id = ? AND status = ? ORDER BY version DESC LIMIT 1", [id, status]);
  const activeRow = (id: string) => rowWithStatus(id, "active");
  const setVersionStatus = (id: string, version: number, status: VersionStatus, note?: string) =>
    db.run("UPDATE skill_versions SET status = ?, decided_at = ?, note = COALESCE(?, note) WHERE skill_id = ? AND version = ?", [status, iso(), note ?? null, id, version]);
  const putFiles = (id: string, version: number, files: Map<string, Buffer>) => {
    for (const [path, data] of files) {
      const hash = sha256(data);
      db.run("INSERT OR IGNORE INTO skill_blobs (hash, content) VALUES (?, ?)", [hash, data]);
      db.run("INSERT OR REPLACE INTO skill_version_files (skill_id, version, path, hash) VALUES (?, ?, ?, ?)", [id, version, path, hash]);
    }
    db.run("UPDATE skill_versions SET has_files = 1 WHERE skill_id = ? AND version = ?", [id, version]);
  };
  /** Support files stored with a version; undefined when the version has no snapshot (too large, or older rows). */
  const filesOf = (row: VersionRow): Map<string, Buffer> | undefined => {
    if (!row.has_files) return undefined;
    const out = new Map<string, Buffer>();
    for (const r of db.all<{ path: string; content: Uint8Array }>(
      "SELECT f.path, b.content FROM skill_version_files f JOIN skill_blobs b ON b.hash = f.hash WHERE f.skill_id = ? AND f.version = ? ORDER BY f.path",
      [row.skill_id, row.version],
    )) out.set(r.path, Buffer.from(r.content));
    return out;
  };
  const filePaths = (row: VersionRow): string[] =>
    row.has_files ? db.all<{ path: string }>("SELECT path FROM skill_version_files WHERE skill_id = ? AND version = ? ORDER BY path", [row.skill_id, row.version]).map((r) => r.path) : [];
  const addVersion = (id: string, content: string, status: VersionStatus, author: string, rationale: string, o: { note?: string; files?: Map<string, Buffer> } = {}): VersionRow =>
    db.tx(() => {
      const next = (db.get<{ v: number | null }>("SELECT MAX(version) AS v FROM skill_versions WHERE skill_id = ?", [id])?.v ?? 0) + 1;
      if (status === "active") db.run("UPDATE skill_versions SET status = 'superseded', decided_at = ? WHERE skill_id = ? AND status = 'active'", [iso(), id]);
      db.run(
        "INSERT INTO skill_versions (skill_id, version, content, content_hash, status, author, rationale, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [id, next, content, sha256(content), status, author, rationale, iso(), o.note ?? null],
      );
      if (o.files) putFiles(id, next, o.files);
      return versionRow(id, next)!;
    });
  const storeScan = (rep: SkillScanReport) => db.run("INSERT INTO skill_scans (skill_id, json, scanned_at) VALUES (?, ?, ?)", [rep.skillId, JSON.stringify(rep), rep.scannedAt]);
  const latestScan = (id: string): SkillScanReport | undefined => {
    const row = db.get<{ json: string }>("SELECT json FROM skill_scans WHERE skill_id = ? ORDER BY scanned_at DESC, rowid DESC LIMIT 1", [id]);
    return row ? (JSON.parse(row.json) as SkillScanReport) : undefined;
  };
  const system = (level: "info" | "warn", key: string, vars: Vars = {}) => bus?.publish({ type: "system", data: { level, message: msg.t(`event.${key}`, vars) } });
  const versionEvent = (skillId: string, version: number | string, state: SkillVersionState, reason?: string) =>
    bus?.publish({ type: "skill.version", data: { skillId, version: String(version), state, ...(reason ? { reason } : {}) } });

  const buildMeta = (rec: SkillRecord, content: string): SkillMeta => {
    const { frontmatter } = parseSkillMd(content);
    const f = teambotFields(frontmatter);
    const active = activeRow(rec.id);
    return SkillMeta.parse({
      id: rec.id,
      name: str(frontmatter.name) || rec.id,
      description: str(frontmatter.description),
      version: String(active?.version ?? 1),
      path: rec.dir,
      source: rec.source,
      trust: rec.trust,
      requiredForTaskTypes: rec.overrides.requiredForTaskTypes ?? f.requiredForTaskTypes,
      requiresTools: rec.overrides.requiresTools ?? f.requiresTools,
      pinned: rec.overrides.pinned ?? f.pinned,
      status: rec.overrides.status ?? "active",
      ...(rec.supersededBy ? { supersededBy: rec.supersededBy } : {}),
      triggers: f.triggers,
      updatedAt: iso(),
    });
  };
  const activeContent = (rec: SkillRecord): string => activeRow(rec.id)?.content ?? readFileSync(join(rec.dir, "SKILL.md"), "utf8");
  const rebuild = (rec: SkillRecord) => {
    rec.meta = buildMeta(rec, activeContent(rec));
    save(rec);
  };

  /** Folder for a skill in TEAMBOT_HOME/skills that never belongs to another skill (folder names need not equal ids). */
  const homeDirFor = (id: string): string => {
    for (let n = 1; ; n++) {
      const dir = join(skillsHome, n === 1 ? id : `${id}-${n}`);
      if (!existsSync(dir)) return dir;
      const file = join(dir, "SKILL.md");
      if (existsSync(file) && toSkillId(str(parseSkillMd(readFileSync(file, "utf8")).frontmatter.name) || basename(dir)) === id) return dir;
    }
  };

  /**
   * Writes a version (SKILL.md and, when it has a snapshot, its support files) to disk. Built-in skills are copied
   * to TEAMBOT_HOME first; the repo stays read-only.
   */
  const writeVersion = (rec: SkillRecord, row: VersionRow) => {
    if (rec.origin === "builtin") {
      const target = homeDirFor(rec.id);
      if (!existsSync(target)) cpSync(rec.dir, target, { recursive: true });
      rec.builtinBase = contentDigest(rec.dir);
      rec.dir = target;
      rec.origin = "home";
    }
    mkdirSync(rec.dir, { recursive: true });
    writeAtomic(join(rec.dir, "SKILL.md"), row.content);
    const files = filesOf(row);
    if (files) syncSupportFiles(rec.dir, files);
    rec.contentHash = sha256(row.content);
    rec.folderHash = contentDigest(rec.dir);
    embedCache.delete(rec.id);
  };

  /** Ends the running shadow (if any) without promoting it; knowledge mirrors this as a rejection. */
  const replaceShadow = (rec: SkillRecord, note: string) => {
    const shadow = rowWithStatus(rec.id, "shadow");
    if (!shadow) return;
    setVersionStatus(rec.id, shadow.version, "replaced", note);
    versionEvent(rec.id, shadow.version, "rejected", note);
  };

  /**
   * A new active version that did not come from the shadow (install update, disk edit, restore, promote, merge,
   * rollback) ends any running shadow and probation: both were measured against a version that is no longer active,
   * and promoting the old shadow would silently undo the new content.
   */
  const dropPending = (rec: SkillRecord, note: string) => {
    replaceShadow(rec, note);
    rec.probation = undefined;
  };

  const directRecord = (id: string): SkillRecord | undefined => records.get(id) ?? records.get(toSkillId(id));
  const resolveRecord = (id: string): SkillRecord | undefined => {
    let rec = directRecord(id);
    for (let hops = 0; rec?.supersededBy && rec.meta.status === "archived" && hops < 5; hops++) rec = records.get(rec.supersededBy);
    return rec;
  };
  const getRec = (id: string): SkillRecord => resolveRecord(id) ?? fail("skill-not-found", 404, { skill: id });
  const getDirect = (id: string): SkillRecord => directRecord(id) ?? fail("skill-not-found", 404, { skill: id });

  // ── discovery ────────────────────────────────────────────────────────────────────────
  const discover = (root: string, out: Map<string, string>, depth = 0) => {
    if (!existsSync(root) || depth > 3) return;
    for (const name of readdirSync(root).sort()) {
      if (name.startsWith(".") || name.startsWith("_") || SUPPORT_DIRS.includes(name)) continue;
      const dir = join(root, name);
      try {
        if (!statSync(dir).isDirectory()) continue;
        const file = join(dir, "SKILL.md");
        if (existsSync(file)) {
          const id = toSkillId(str(parseSkillMd(readFileSync(file, "utf8")).frontmatter.name) || name);
          if (id && !out.has(id)) out.set(id, dir);
        } else discover(dir, out, depth + 1);
      } catch (err) {
        system("warn", "unreadable", { dir, error: (err as Error).message });
      }
    }
  };

  /** Folders in TEAMBOT_HOME/skills may be dropped there by the person or by anything with file access: scan them. */
  const scanDropped = (rec: SkillRecord, dir: string) => {
    const rep = scanDir(dir, rec.id, iso());
    storeScan(rep);
    if (rep.verdict === "clean" || rec.overrides.status === "quarantine") return;
    rec.overrides.status = "quarantine";
    const rules = [...new Set(rep.findings.filter((f) => f.severity === "critical" || f.severity === "high").map((f) => f.ruleId ?? f.rule))].join(", ");
    notifier?.notify({ title: msg.t("quarantine.title", { skill: rec.id }), body: msg.t("quarantine.body", { skill: rec.id, rules }), priority: "normal", reason: "needs-you" });
    system("warn", "quarantined", { skill: rec.id, rules });
  };

  /**
   * A home copy of a built-in skill (made when a version was written) does not follow the repo any more. When the
   * built-in folder changes (a TeamBot update), the new built-in runs as a shadow against the local version, so the
   * results decide; for a pinned skill it waits for the person.
   */
  const offerBuiltinUpdate = (rec: SkillRecord, dir: string) => {
    const digest = contentDigest(dir);
    if (digest === rec.builtinBase) return;
    rec.builtinBase = digest;
    // The local copy already has exactly this content (SKILL.md and support files).
    if (digest === rec.folderHash) return;
    const content = readFileSync(join(dir, "SKILL.md"), "utf8");
    const pinned = rec.meta.pinned;
    const state = pinned ? "proposed" : "shadow";
    const reason = msg.t("note.builtinUpdate");
    if (!pinned) replaceShadow(rec, msg.t("note.replacedBy", { reason }));
    const files = readSupportFiles(dir);
    const row = addVersion(rec.id, content, state, "builtin-update", reason, { ...(pinned ? { note: msg.t("note.pinnedWaits") } : {}), ...(files ? { files } : {}) });
    versionEvent(rec.id, row.version, state, reason);
    if (pinned) notifier?.notify({ title: msg.t("builtinUpdate.title", { skill: rec.id }), body: msg.t("builtinUpdate.body", { skill: rec.id, version: row.version }), priority: "low", reason: "summary" });
  };

  const refreshOne = (id: string, loc: { dir: string; origin: SkillRecord["origin"] }, builtinOf?: string) => {
    const content = readFileSync(join(loc.dir, "SKILL.md"), "utf8");
    const hash = sha256(content);
    const digest = contentDigest(loc.dir);
    const stored = records.has(id) ? undefined : db.get<{ json: string }>("SELECT json FROM skills WHERE id = ?", [id]);
    let rec = records.get(id) ?? (stored ? (JSON.parse(stored.json) as SkillRecord) : undefined);
    const snapshot = () => readSupportFiles(loc.dir);
    const attachToActive = () => {
      const active = activeRow(id);
      const files = active && !active.has_files ? snapshot() : undefined;
      if (active && files) putFiles(id, active.version, files);
    };
    if (!rec) {
      rec = {
        id, dir: loc.dir, origin: loc.origin,
        source: loc.origin === "builtin" ? { kind: "builtin" } : { kind: "user" },
        trust: loc.origin === "builtin" ? "official" : "own-result",
        contentHash: hash, overrides: {}, createdAt: iso(), meta: undefined as unknown as SkillMeta,
      };
      if (activeRow(id)?.content_hash !== hash) {
        const files = snapshot();
        addVersion(id, content, "active", loc.origin === "builtin" ? "builtin" : "disk", "", files ? { files } : {});
      } else attachToActive();
      if (loc.origin === "home") scanDropped(rec, loc.dir);
    } else {
      rec.dir = loc.dir;
      rec.origin = loc.origin;
      const changed = rec.folderHash !== undefined ? rec.folderHash !== digest : rec.contentHash !== hash && activeRow(id)?.content_hash !== hash;
      if (changed) {
        const files = snapshot();
        const row = addVersion(id, content, "active", loc.origin === "builtin" ? "builtin-update" : "disk", msg.t("note.changedOnDisk"), files ? { files } : {});
        dropPending(rec, msg.t("note.replacedBy", { reason: msg.t("note.changedOnDisk") }));
        system("info", "changedOnDisk", { skill: id, version: row.version });
        if (loc.origin === "home") scanDropped(rec, loc.dir);
      } else attachToActive();
    }
    rec.contentHash = hash;
    rec.folderHash = digest;
    rec.meta = buildMeta(rec, content);
    if (loc.origin === "home" && rec.builtinBase && builtinOf) offerBuiltinUpdate(rec, builtinOf);
    save(rec);
  };

  const refresh = () => {
    const builtins = new Map<string, string>();
    const homes = new Map<string, string>();
    discover(builtinDir, builtins);
    discover(skillsHome, homes);
    const found = new Map<string, { dir: string; origin: SkillRecord["origin"] }>();
    for (const [id, dir] of builtins) found.set(id, { dir, origin: "builtin" });
    for (const [id, dir] of homes) found.set(id, { dir, origin: "home" });
    for (const [id, loc] of found) {
      try {
        refreshOne(id, loc, builtins.get(id));
      } catch (err) {
        system("warn", "unreadable", { dir: loc.dir, error: (err as Error).message });
      }
    }
    // The stored record stays: a folder that comes back keeps its pin, quarantine and successor.
    for (const id of [...records.keys()]) if (!found.has(id)) records.delete(id);
    embedCache.clear();
  };

  // ── routing ──────────────────────────────────────────────────────────────────────────
  const linkedFiles = (dir: string): string[] => {
    const out: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d).sort()) {
        const full = join(d, name);
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) walk(full);
        else out.push(relative(dir, full).split(sep).join("/"));
      }
    };
    for (const sub of SUPPORT_DIRS) if (existsSync(join(dir, sub))) walk(join(dir, sub));
    return out;
  };
  /** The support files a run of this version sees: the version's snapshot, or the folder for rows without one. */
  const referencesOf = (rec: SkillRecord, row: VersionRow): string[] => (row.has_files ? filePaths(row).filter(inSupportDir) : linkedFiles(rec.dir));

  const embedTextOf = (dir: string, fallbackName: string, content: string): string => {
    const { frontmatter, body } = parseSkillMd(content);
    let text = `${str(frontmatter.name) || fallbackName}\n${str(frontmatter.description)}\n\n${body}`;
    for (const ref of existsSync(dir) ? linkedFiles(dir).filter((f) => f.startsWith("references/") && f.endsWith(".md")) : []) {
      if (text.length >= opts.maxEmbedChars) break;
      text += `\n\n${readFileSync(join(dir, ref), "utf8")}`;
    }
    return text.slice(0, opts.maxEmbedChars);
  };
  /** Embedded text of a skill's active version; cached until the content or folder changes (refresh, writes). */
  const embedText = (rec: SkillRecord, content: string): string => {
    const key = `${sha256(content)}|${rec.dir}`;
    const hit = embedCache.get(rec.id);
    if (hit?.key === key) return hit.text;
    const text = embedTextOf(rec.dir, rec.id, content);
    embedCache.set(rec.id, { key, text });
    return text;
  };

  const isActive = (r: SkillRecord) => r.meta.status === "active";
  const docsFor = (recs: SkillRecord[], overrides = new Map<string, string>()): RankDoc[] =>
    recs.map((r) => {
      const o = overrides.get(r.id);
      return { id: r.id, text: o === undefined ? embedText(r, activeContent(r)) : embedTextOf(r.dir, r.id, o) };
    });

  /** Ranked suggestions above the score floor, best first. */
  const suggest = async (query: string, docs: RankDoc[]) => {
    const { results, mode } = await router.rank(query, docs);
    const floor = mode === "embedding" ? opts.minEmbeddingScore : opts.minLexicalScore;
    return { mode, ranked: results.filter((r) => r.score >= floor).sort((a, b) => b.score - a.score) };
  };

  const toolsAvailable = (agent: AgentDefinition): ((r: SkillRecord) => boolean) => {
    if (!deps.tools) return () => true;
    const ids = new Set(deps.tools.toolsFor(agent).map((t) => t.id));
    return (r) => r.meta.requiresTools.every((t) => ids.has(t));
  };

  const routeEval = async (targetId: string, should: string[], shouldNot: string[], docs: RankDoc[]): Promise<Omit<TriggerEvalReport, "skillId">> => {
    const results: TriggerEvalResult[] = [];
    let mode: TriggerEvalReport["mode"] = "lexical";
    for (const [prompt, expect] of [...should.map((p) => [p, "trigger"] as const), ...shouldNot.map((p) => [p, "no-trigger"] as const)]) {
      const s = await suggest(prompt, docs);
      mode = s.mode;
      const top = s.ranked.slice(0, opts.suggestCount);
      const idx = top.findIndex((r) => r.skillId === targetId);
      const score = s.ranked.find((r) => r.skillId === targetId)?.score ?? 0;
      results.push({ prompt, expect, ok: expect === "trigger" ? idx >= 0 : idx < 0, ...(idx >= 0 ? { rank: idx + 1 } : {}), score });
    }
    return { passed: results.filter((r) => r.ok).length, total: results.length, mode, results };
  };

  const evalWith = async (rec: SkillRecord, content: string, exclude = new Set<string>()) => {
    const f = teambotFields(parseSkillMd(content).frontmatter);
    const pool = [...records.values()].filter((r) => (isActive(r) || r.id === rec.id) && !exclude.has(r.id));
    const docs = docsFor(pool, new Map([[rec.id, content]]));
    return { skillId: rec.id, ...(await routeEval(rec.id, f.triggers.should, f.triggers.shouldNot, docs)) };
  };

  // ── outcomes, shadow and probation ───────────────────────────────────────────────────
  const outcomeCounts = (id: string, version: string | number, since = "") =>
    db.get<{ total: number; ok: number }>(
      "SELECT COUNT(*) AS total, COALESCE(SUM(o.succeeded), 0) AS ok FROM skill_loads l JOIN skill_run_outcomes o ON o.run_id = l.run_id WHERE l.skill_id = ? AND l.version = ? AND l.at >= ?",
      [id, String(version), since],
    ) ?? { total: 0, ok: 0 };

  const activate = (rec: SkillRecord, row: VersionRow, note: string) => {
    db.tx(() => {
      db.run("UPDATE skill_versions SET status = 'superseded', decided_at = ? WHERE skill_id = ? AND status = 'active'", [iso(), rec.id]);
      setVersionStatus(rec.id, row.version, "active", note);
    });
    writeVersion(rec, row);
    rebuild(rec);
  };

  const evaluateShadow = (rec: SkillRecord) => {
    const shadow = rowWithStatus(rec.id, "shadow");
    const active = activeRow(rec.id);
    if (!shadow || !active || rec.meta.pinned) return;
    const s = outcomeCounts(rec.id, shadow.version, shadow.created_at);
    const a = outcomeCounts(rec.id, active.version, shadow.created_at);
    if (s.total < opts.shadowMinRuns || a.total < opts.shadowMinRuns) return;
    const sRate = s.ok / s.total;
    const aRate = a.ok / a.total;
    const vars = { skill: rec.id, version: shadow.version, rate: pct(sRate), baseline: pct(aRate) };
    if (sRate >= aRate) {
      const note = msg.t("note.shadowPromoted", vars);
      activate(rec, shadow, note);
      rec.probation = { version: String(shadow.version), since: iso(), baselineRate: aRate, previousVersion: String(active.version) };
      save(rec);
      versionEvent(rec.id, shadow.version, "promoted", note);
    } else if (zWorse(s, a) >= opts.shadowRejectZ || (s.total >= opts.shadowMaxRuns && a.total >= opts.shadowMaxRuns)) {
      const note = msg.t("note.shadowRejected", vars);
      setVersionStatus(rec.id, shadow.version, "rejected", note);
      versionEvent(rec.id, shadow.version, "rejected", note);
    }
  };

  /**
   * Agents report how a shadow version worked: it stops early when enough distinct runs report it negatively, more
   * of them negative than positive, and its share of negative runs is above the active version's in the same period.
   */
  const evaluateShadowFeedback = (rec: SkillRecord) => {
    const shadow = rowWithStatus(rec.id, "shadow");
    const active = activeRow(rec.id);
    if (!shadow || !active) return;
    const since = shadow.created_at;
    const runsWith = (version: number, verdicts: readonly string[]) =>
      db.get<{ n: number }>(`SELECT COUNT(DISTINCT run_id) AS n FROM skill_feedback WHERE skill_id = ? AND version = ? AND at >= ? AND verdict IN (${verdicts.map(() => "?").join(",")})`,
        [rec.id, String(version), since, ...verdicts])?.n ?? 0;
    const loads = (version: number) => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM skill_loads WHERE skill_id = ? AND version = ? AND at >= ?", [rec.id, String(version), since])?.n ?? 0;
    const sNeg = runsWith(shadow.version, NEGATIVE);
    if (sNeg < opts.shadowStopNegatives || sNeg <= runsWith(shadow.version, ["worked"])) return;
    const sShare = sNeg / Math.max(1, loads(shadow.version));
    const aShare = runsWith(active.version, NEGATIVE) / Math.max(1, loads(active.version));
    if (sShare <= aShare) return;
    const note = msg.t("note.shadowStoppedByFeedback", { negative: sNeg, runs: loads(shadow.version) });
    setVersionStatus(rec.id, shadow.version, "rejected", note);
    versionEvent(rec.id, shadow.version, "rejected", note);
  };

  const evaluateProbation = (rec: SkillRecord) => {
    const p = rec.probation;
    if (!p) return;
    if (String(activeRow(rec.id)?.version) !== p.version) {
      rec.probation = undefined;
      save(rec);
      return;
    }
    const o = outcomeCounts(rec.id, p.version, p.since);
    if (o.total < opts.shadowMinRuns) return;
    const rate = o.ok / o.total;
    const vars = { skill: rec.id, version: p.version, previous: p.previousVersion, rate: pct(rate), baseline: pct(p.baselineRate) };
    if (rate < p.baselineRate - opts.regressionMargin) {
      if (rec.meta.pinned) {
        notifier?.notify({ title: msg.t("regression.pinned.title", vars), body: msg.t("regression.pinned.body", vars), priority: "normal", reason: "important-change" });
        rec.probation = undefined;
        save(rec);
        return;
      }
      const prev = versionRow(rec.id, Number(p.previousVersion));
      if (!prev) return;
      const note = msg.t("note.regression", vars);
      db.tx(() => {
        setVersionStatus(rec.id, Number(p.version), "rolled-back", note);
        setVersionStatus(rec.id, prev.version, "active", msg.t("note.restoredAfterRegression"));
      });
      writeVersion(rec, prev);
      rec.probation = undefined;
      rebuild(rec);
      versionEvent(rec.id, p.version, "rolled-back", note);
      notifier?.notify({ title: msg.t("rollback.title", vars), body: msg.t("rollback.body", vars), priority: "normal", reason: "important-change" });
    } else if (o.total >= opts.probationRuns) {
      rec.probation = undefined;
      save(rec);
    }
  };

  const recordOutcome = (runId: string, outcome: RunOutcome | "stopped") => {
    const succeeded = SUCCESS.has(outcome) ? 1 : FAILURE.has(outcome) ? 0 : undefined;
    if (succeeded === undefined) return;
    const loads = db.all<{ skill_id: string; version: string }>("SELECT skill_id, version FROM skill_loads WHERE run_id = ?", [runId]);
    if (!loads.length) return;
    if (db.run("INSERT OR IGNORE INTO skill_run_outcomes (run_id, succeeded, at) VALUES (?, ?, ?)", [runId, succeeded, iso()]).changes === 0) return;
    for (const l of loads) {
      const rec = records.get(l.skill_id);
      if (!rec) continue;
      if (rec.probation?.version === l.version) evaluateProbation(rec);
      evaluateShadow(rec);
    }
  };

  // The engine calls recordOutcome once per run; run.finished is a fallback with the same reading of the report.
  const unsubscribe = bus?.subscribe(
    (e) => {
      if (e.type !== "run.finished") return;
      const outcome = outcomeOfRun(e.data);
      if (outcome) recordOutcome(e.data.id, outcome);
    },
    (e) => e.type === "run.finished",
  );

  // ── person actions on versions ───────────────────────────────────────────────────────
  const promoteRow = (rec: SkillRecord, row: VersionRow): SkillMeta => {
    const note = msg.t("note.promotedByPerson");
    activate(rec, row, note);
    dropPending(rec, msg.t("note.replacedBy", { reason: note }));
    save(rec);
    versionEvent(rec.id, row.version, "promoted", note);
    return rec.meta;
  };

  /** "Restore the previous version": the version that was active just before the current one. */
  const rollback = (rec: SkillRecord): SkillMeta => {
    const active = activeRow(rec.id) ?? fail("no-active-version", 409, { skill: rec.id });
    const prev = db.get<VersionRow>(
      "SELECT * FROM skill_versions WHERE skill_id = ? AND status = 'superseded' AND version <> ? ORDER BY decided_at DESC, version DESC LIMIT 1",
      [rec.id, active.version],
    ) ?? fail("no-previous-version", 409, { skill: rec.id });
    const note = msg.t("note.rolledBackByPerson", { previous: prev.version });
    db.tx(() => {
      setVersionStatus(rec.id, active.version, "rolled-back", note);
      setVersionStatus(rec.id, prev.version, "active", note);
    });
    writeVersion(rec, prev);
    dropPending(rec, msg.t("note.replacedBy", { reason: note }));
    rebuild(rec);
    versionEvent(rec.id, active.version, "rolled-back", note);
    return rec.meta;
  };

  const update = (rec: SkillRecord, patch: MetaPatch): SkillMeta => {
    // Field by field: zod 4 applies .default() inside .partial(), which would reset fields the patch leaves out.
    const valid: MetaPatch = {};
    const parse = <S extends z.ZodType>(schema: S, v: unknown, field: string): z.output<S> => {
      const r = schema.safeParse(v);
      return r.success ? r.data : fail("invalid-field", 400, { field });
    };
    if (patch.pinned !== undefined) valid.pinned = parse(SkillMeta.shape.pinned, patch.pinned, "pinned");
    if (patch.status !== undefined) valid.status = parse(SkillMeta.shape.status, patch.status, "status");
    if (patch.requiredForTaskTypes !== undefined) valid.requiredForTaskTypes = parse(SkillMeta.shape.requiredForTaskTypes, patch.requiredForTaskTypes, "requiredForTaskTypes");
    if (patch.requiresTools !== undefined) valid.requiresTools = parse(SkillMeta.shape.requiresTools, patch.requiresTools, "requiresTools");
    rec.overrides = { ...rec.overrides, ...valid };
    if (valid.status && valid.status !== "archived") delete rec.supersededBy;
    rebuild(rec);
    return rec.meta;
  };

  // ── curation helpers ─────────────────────────────────────────────────────────────────
  const proposalFrom = (r: ProposalRow): CurationProposal => ({
    id: r.id, kind: r.kind as CurationProposal["kind"], skillIds: JSON.parse(r.skill_ids) as string[], reason: r.reason,
    evidence: JSON.parse(r.evidence) as Record<string, unknown>, status: r.status as CurationProposal["status"],
    ...(r.note ? { note: r.note } : {}), createdAt: r.created_at, ...(r.decided_at ? { decidedAt: r.decided_at } : {}),
  });
  const pendingCount = () => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM skill_proposals WHERE status = 'pending'")?.n ?? 0;
  const addProposal = (kind: CurationProposal["kind"], skillIds: string[], pairKey: string, reason: string, evidence: Record<string, unknown>): boolean => {
    if (db.get("SELECT 1 FROM skill_proposals WHERE kind = ? AND pair_key = ? AND status IN ('pending', 'dismissed', 'applied')", [kind, pairKey])) return false;
    if (pendingCount() >= opts.maxPendingProposals) return false;
    db.run("INSERT INTO skill_proposals (id, kind, skill_ids, pair_key, reason, evidence, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)",
      [newId("skp"), kind, JSON.stringify(skillIds), pairKey, reason, JSON.stringify(evidence), iso()]);
    return true;
  };
  /** Drops cached vectors of texts no active skill has any more (old versions, rejected proposals). */
  const pruneEmbeddings = () => {
    const live = new Set<string>();
    for (const r of records.values()) {
      if (!isActive(r)) continue;
      const text = embedText(r, activeContent(r));
      live.add(sha256(text));
      live.add(sha256(chunkText(text, opts.chunkChars)[0] ?? ""));
    }
    for (const { text_hash } of db.all<{ text_hash: string }>("SELECT DISTINCT text_hash FROM skill_embeddings")) {
      if (!live.has(text_hash)) db.run("DELETE FROM skill_embeddings WHERE text_hash = ?", [text_hash]);
    }
  };
  /** Retention: history older than retentionDays goes, except what still decides something (see README). */
  const pruneHistory = () => {
    const cutoff = new Date(now().getTime() - opts.retentionDays * DAY).toISOString();
    db.tx(() => {
      db.run("DELETE FROM skill_loads WHERE at < ?", [cutoff]);
      db.run("DELETE FROM skill_run_outcomes WHERE at < ? OR run_id NOT IN (SELECT run_id FROM skill_loads)", [cutoff]);
      db.run("DELETE FROM skill_feedback WHERE at < ?", [cutoff]);
      db.run("DELETE FROM skill_scans WHERE scanned_at < ? AND rowid NOT IN (SELECT MAX(rowid) FROM skill_scans GROUP BY skill_id)", [cutoff]);
      db.run("DELETE FROM skill_proposals WHERE status IN ('expired', 'applied') AND COALESCE(decided_at, created_at) < ?", [cutoff]);
      // The newest row of a skill always stays, so version numbers are never handed out twice.
      const stale = "SELECT skill_id, version FROM skill_versions v WHERE status IN ('rejected', 'replaced') AND COALESCE(decided_at, created_at) < ? AND version < (SELECT MAX(version) FROM skill_versions m WHERE m.skill_id = v.skill_id)";
      db.run(`DELETE FROM skill_version_files WHERE (skill_id, version) IN (${stale})`, [cutoff]);
      db.run(`DELETE FROM skill_versions WHERE (skill_id, version) IN (${stale})`, [cutoff]);
      db.run("DELETE FROM skill_blobs WHERE hash NOT IN (SELECT hash FROM skill_version_files)");
    });
  };
  const loadCount = (id: string) => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM skill_loads WHERE skill_id = ?", [id])?.n ?? 0;

  const generateMerge = async (keeper: SkillRecord, absorbed: SkillRecord): Promise<string> => {
    if (!models) return fail("no-model", 409);
    const text = `<skill id="${keeper.id}">\n${activeContent(keeper)}\n</skill>\n\n<skill id="${absorbed.id}">\n${activeContent(absorbed)}\n</skill>`;
    const res = await models.generate({ role: "cheap", system: prompts.get("merge"), messages: [{ role: "user", parts: [{ type: "text", text }] }], maxOutputTokens: 6000 });
    return res.text.trim().replace(/^```(?:markdown|md)?\s*\n/, "").replace(/\n```\s*$/, "");
  };

  const applyMerge = async (proposalId: string, mergedContent?: string) => {
    const row = db.get<ProposalRow>("SELECT * FROM skill_proposals WHERE id = ?", [proposalId]);
    if (!row || row.kind !== "merge" || row.status !== "pending") return { ok: false, reasons: [msg.t("merge.notPending")] };
    const [a, b] = (JSON.parse(row.skill_ids) as string[]).map((id) => records.get(id));
    if (!a || !b || !isActive(a) || !isActive(b)) return { ok: false, reasons: [msg.t("merge.notActive")] };
    if (a.meta.pinned || b.meta.pinned) return { ok: false, reasons: [msg.t("merge.pinned")] };
    const [keeper, absorbed] = loadCount(b.id) > loadCount(a.id) ? [b, a] : [a, b];
    const reasons: string[] = [];
    let raw: string;
    try {
      raw = mergedContent ?? (await generateMerge(keeper, absorbed));
    } catch (err) {
      return { ok: false, reasons: [(err as Error).message] };
    }
    const parsed = parseSkillMd(raw);
    const fk = teambotFields(parseSkillMd(activeContent(keeper)).frontmatter);
    const fa = teambotFields(parseSkillMd(activeContent(absorbed)).frontmatter);
    const union = (x: string[], y: string[]) => [...new Set([...x, ...y])];
    const should = union(fk.triggers.should, fa.triggers.should);
    const shouldNot = union(fk.triggers.shouldNot, fa.triggers.shouldNot).filter((p) => !should.includes(p));
    const fm = withTeambotFields(
      { ...parsed.frontmatter, name: keeper.meta.name, description: str(parsed.frontmatter.description) || keeper.meta.description },
      {
        requiredForTaskTypes: union(keeper.meta.requiredForTaskTypes, absorbed.meta.requiredForTaskTypes),
        requiresTools: union(keeper.meta.requiresTools, absorbed.meta.requiresTools),
        triggers: { should, shouldNot },
      },
    );
    const content = composeSkillMd(fm, parsed.body);
    if (!parsed.body.trim()) reasons.push(msg.t("merge.noBody"));
    if (Buffer.byteLength(content) > opts.maxSkillBytes) reasons.push(msg.t("merge.tooLarge"));
    const introduced = introducedFindings([...scanBytes(Buffer.from(activeContent(keeper)), "SKILL.md"), ...scanBytes(Buffer.from(activeContent(absorbed)), "SKILL.md")], scanBytes(Buffer.from(content), "SKILL.md"));
    if (verdictOf(introduced) !== "clean") reasons.push(msg.t("merge.findings", { rules: introduced.filter((f) => f.severity === "critical" || f.severity === "high").map((f) => f.ruleId ?? f.rule).join(", ") }));
    if (!should.length) reasons.push(msg.t("merge.noTriggers"));
    else {
      const pool = [...records.values()].filter((r) => isActive(r) && r.id !== absorbed.id);
      const ev = await routeEval(keeper.id, should, shouldNot, docsFor(pool, new Map([[keeper.id, content]])));
      const failed = ev.results.filter((r) => !r.ok);
      if (failed.length) reasons.push(msg.t("merge.triggersFailed", { prompts: failed.map((r) => r.prompt).join(" | ") }));
    }
    if (reasons.length) {
      db.run("UPDATE skill_proposals SET note = ? WHERE id = ?", [reasons.join("; "), proposalId]);
      return { ok: false, reasons };
    }
    // The checks above awaited the model and the router; another call may have applied or changed things meanwhile.
    const still = db.get<{ status: string }>("SELECT status FROM skill_proposals WHERE id = ?", [proposalId]);
    if (still?.status !== "pending" || !isActive(keeper) || !isActive(absorbed) || keeper.meta.pinned || absorbed.meta.pinned) {
      return { ok: false, reasons: [msg.t("merge.changed")] };
    }
    // The merged body may point at the absorbed skill's references: keep them where the keeper has no file there.
    const keeperRow = activeRow(keeper.id);
    const absorbedRow = activeRow(absorbed.id);
    const keeperFiles = keeperRow ? filesOf(keeperRow) : undefined;
    const absorbedFiles = absorbedRow ? filesOf(absorbedRow) : undefined;
    const files = keeperFiles && absorbedFiles ? new Map([...absorbedFiles, ...keeperFiles]) : keeperFiles;
    const reason = msg.t("note.merged", { absorbed: absorbed.id, keeper: keeper.id, evals: should.length + shouldNot.length });
    const merged = addVersion(keeper.id, content, "active", "curator-merge", reason, files ? { files } : {});
    dropPending(keeper, msg.t("note.replacedBy", { reason }));
    writeVersion(keeper, merged);
    // User overrides win over the file, so they must carry the absorbed skill's duties too.
    if (keeper.overrides.requiredForTaskTypes) keeper.overrides.requiredForTaskTypes = union(keeper.overrides.requiredForTaskTypes, absorbed.meta.requiredForTaskTypes);
    if (keeper.overrides.requiresTools) keeper.overrides.requiresTools = union(keeper.overrides.requiresTools, absorbed.meta.requiresTools);
    rebuild(keeper);
    dropPending(absorbed, msg.t("note.replacedBy", { reason }));
    absorbed.overrides.status = "archived";
    absorbed.supersededBy = keeper.id;
    rebuild(absorbed);
    db.run("UPDATE skill_proposals SET status = 'applied', decided_at = ? WHERE id = ?", [iso(), proposalId]);
    versionEvent(keeper.id, merged.version, "promoted", reason);
    system("info", "merged", { absorbed: absorbed.id, keeper: keeper.id });
    return { ok: true, reasons: [], meta: keeper.meta };
  };

  // ── install ──────────────────────────────────────────────────────────────────────────
  const fetchOptions = (): FetchOptions => ({
    fetch: deps.fetch ?? globalThis.fetch,
    fail,
    ...(deps.githubToken ? { githubToken: deps.githubToken } : {}),
    isCurrent: (url, pin) => [...records.values()].some((r) => r.source.url === url && !!r.source.pin && (r.source.pin === pin || (pin.endsWith("@") && r.source.pin.startsWith(pin)))),
  });

  const trustFor = (kind: SkillMeta["source"]["kind"], repo?: string): Trust =>
    kind === "github" || kind === "skills.sh" ? (repo && trustedRepos.has(repo.toLowerCase()) ? "official" : "community") : kind === "clawhub" ? "community" : "unverified";

  const stagedSkill = (staging: string) => {
    const content = readFileSync(join(staging, "SKILL.md"), "utf8");
    const { frontmatter } = parseSkillMd(content);
    const id = toSkillId(str(frontmatter.name));
    if (!id || !str(frontmatter.description)) return fail("skill-front-matter", 400);
    if (RESERVED_NAME.test(id)) return fail("reserved-name", 400, { skill: id });
    return { id, content, frontmatter };
  };

  const install = async (source: { kind: InstallKind; ref: string }) => {
    if (!["github", "url", "file"].includes(source.kind) || typeof source.ref !== "string" || !source.ref.trim()) return fail("invalid-source", 400, { source: String(source.ref) });
    return locks.run(`install:${source.kind}:${source.ref.trim()}`, async () => {
      const staging = join(skillsHome, ".staging", newId("stg"));
      try {
        const fetched = await fetchSkill(source, staging, fetchOptions());
        if (fetched.unchanged) {
          const rec = [...records.values()].find((r) => r.source.url === fetched.url);
          if (rec) return { meta: rec.meta, scan: latestScan(rec.id) ?? report(rec.id, [], iso()) };
        }
        const { id, content } = stagedSkill(staging);
        return await locks.run(`skill:${id}`, async () => {
          const existing = records.get(id);
          if (existing && (existing.source.kind !== fetched.kind || existing.source.url !== fetched.url)) return fail("skill-exists", 409, { skill: id });
          if (existing?.meta.pinned) return fail("skill-pinned", 409, { skill: id });
          if (existing?.source.pin === fetched.pin) return { meta: existing.meta, scan: latestScan(id) ?? report(id, [], iso()) };
          const scan = scanDir(staging, id, iso());
          storeScan(scan);
          if (scan.verdict === "block") return { scan };
          const files = readSupportFiles(staging);
          const trust = trustFor(fetched.kind, fetched.repo);
          const target = existing?.origin === "home" ? existing.dir : homeDirFor(id);
          mkdirSync(skillsHome, { recursive: true });
          // Swap folders so a failed rename leaves the previous install in place.
          const backup = `${staging}.old`;
          const hadOld = existsSync(target);
          if (hadOld) renameSync(target, backup);
          try {
            renameSync(staging, target);
          } catch (err) {
            if (hadOld) renameSync(backup, target);
            throw err;
          }
          rmSync(backup, { recursive: true, force: true });
          const rec: SkillRecord = existing ?? { id, dir: target, origin: "home", source: { kind: fetched.kind }, trust, contentHash: "", overrides: {}, createdAt: iso(), meta: undefined as unknown as SkillMeta };
          rec.dir = target;
          rec.origin = "home";
          rec.source = { kind: fetched.kind, url: fetched.url, pin: fetched.pin };
          rec.trust = trust;
          const quarantine = scan.verdict === "warn" && trust !== "official";
          if (quarantine) rec.overrides.status = "quarantine";
          else if (rec.overrides.status === "quarantine") delete rec.overrides.status;
          addVersion(id, content, "active", `install:${fetched.kind}`, fetched.pin, files ? { files } : {});
          if (existing) dropPending(rec, msg.t("note.replacedBy", { reason: msg.t("note.installUpdate") }));
          rec.contentHash = sha256(content);
          rec.folderHash = contentDigest(target);
          embedCache.delete(id);
          rebuild(rec);
          system(quarantine ? "warn" : "info", "installed", { skill: id, url: fetched.url, pin: fetched.pin, verdict: scan.verdict });
          return { meta: rec.meta, scan };
        });
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    });
  };

  const actNow = (rec: SkillRecord, action: SkillAction): SkillMeta => {
    switch (action) {
      case "enable":
        return update(rec, { status: "active" });
      case "disable":
        return update(rec, { status: "disabled" });
      case "archive":
        return update(rec, { status: "archived" });
      case "pin":
        return update(rec, { pinned: true });
      case "unpin":
        return update(rec, { pinned: false });
      case "promote": {
        const pending = rowWithStatus(rec.id, "shadow") ?? rowWithStatus(rec.id, "proposed") ?? fail("no-pending-version", 409, { skill: rec.id });
        return promoteRow(rec, pending);
      }
      case "rollback":
        return rollback(rec);
      default:
        return fail("invalid-action", 400, { action: String(action) });
    }
  };

  // ── the service ──────────────────────────────────────────────────────────────────────
  const service: TeamBotSkillService = {
    refresh,
    list: () => [...records.values()].map((r) => r.meta).sort((a, b) => a.id.localeCompare(b.id)),
    get: (id) => directRecord(id)?.meta,

    async offer(agent, task) {
      const visible = toolsAvailable(agent);
      const active = [...records.values()].filter(isActive);
      const required = active.filter((r) => r.meta.requiredForTaskTypes.includes(task.type)).map((r) => r.id);
      const fixed = [...new Set(agent.skills.map((id) => resolveRecord(id)).filter((r): r is SkillRecord => !!r && isActive(r) && visible(r)).map((r) => r.id))].filter((id) => !required.includes(id));
      const taken = new Set([...required, ...fixed]);
      const pool = active.filter((r) => !taken.has(r.id) && visible(r));
      const { ranked } = task.text.trim() ? await suggest(task.text, docsFor(pool)) : { ranked: [] };
      const offer: SkillOffer = { required, fixed, suggested: ranked.slice(0, opts.suggestCount).map((r) => ({ skillId: r.skillId, score: Math.round(r.score * 1000) / 1000 })) };
      return offer;
    },

    async load(skillId, runId, agentId) {
      const rec = getRec(skillId);
      if (!isActive(rec)) return fail("skill-not-loadable", 409, { skill: rec.id, status: rec.meta.status });
      const prior = db.get<{ version: string }>("SELECT version FROM skill_loads WHERE run_id = ? AND skill_id = ?", [runId, rec.id]);
      let row = prior ? versionRow(rec.id, Number(prior.version)) : undefined;
      if (!row) {
        const shadow = rowWithStatus(rec.id, "shadow");
        const useShadow = shadow && !rec.meta.pinned && (Number.parseInt(sha256(`${runId}:${rec.id}`).slice(0, 8), 16) & 1) === 0;
        row = (useShadow ? shadow : activeRow(rec.id)) ?? fail("no-active-version", 409, { skill: rec.id });
        db.run("INSERT OR IGNORE INTO skill_loads (run_id, skill_id, version, at) VALUES (?, ?, ?, ?)", [runId, rec.id, String(row.version), iso()]);
        bus?.publish({ type: "run.skill.loaded", runId, ...(agentId ? { agentId } : {}), data: { skillId: rec.id, version: String(row.version) } });
      }
      return { body: parseSkillMd(row.content).body, references: referencesOf(rec, row), version: String(row.version) };
    },

    async body(skillId) {
      const rec = getDirect(skillId);
      return parseSkillMd(activeContent(rec)).body;
    },

    loadsForRun: (runId) => db.all<{ skill_id: string; version: string; at: string }>("SELECT skill_id, version, at FROM skill_loads WHERE run_id = ? ORDER BY at, rowid", [runId]).map((r) => ({ skillId: r.skill_id, version: r.version, at: r.at })),

    assertRequiredLoaded(taskType, runId) {
      const required = [...records.values()].filter((r) => isActive(r) && r.meta.requiredForTaskTypes.includes(taskType)).map((r) => r.id);
      const loaded = new Set(db.all<{ skill_id: string }>("SELECT skill_id FROM skill_loads WHERE run_id = ?", [runId]).map((r) => r.skill_id));
      const missing = required.filter((id) => !loaded.has(id));
      return missing.length ? { ok: false, missing } : { ok: true };
    },

    feedback(f) {
      const parsed = SkillFeedback.omit({ id: true, at: true }).safeParse(f);
      if (!parsed.success) return fail("invalid-feedback", 400, { issues: parsed.error.issues.map((i) => i.path.join(".") || i.message).join(", ") });
      const input = parsed.data;
      const rec = getRec(input.skillId);
      if (!versionRow(rec.id, Number(input.version))) return fail("version-not-found", 404, { skill: rec.id, version: input.version });
      const full: SkillFeedback = { ...input, skillId: rec.id, id: newId("skf"), at: iso() };
      db.run("INSERT INTO skill_feedback (id, skill_id, version, run_id, agent_id, verdict, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [full.id, full.skillId, full.version, full.runId, full.agentId, full.verdict, full.reason, full.at]);
      bus?.publish({ type: "skill.feedback", runId: full.runId, agentId: full.agentId, data: { skillId: full.skillId, verdict: full.verdict, reason: full.reason } });
      if ((NEGATIVE as readonly string[]).includes(full.verdict) && String(rowWithStatus(rec.id, "shadow")?.version) === full.version) evaluateShadowFeedback(rec);
      return full;
    },

    recordOutcome,

    stats(skillId) {
      const id = skillId ? (resolveRecord(skillId)?.id ?? skillId) : undefined;
      const where = id ? " WHERE skill_id = ?" : "";
      const params = id ? [id] : [];
      const map = new Map<string, SkillStats>();
      const entry = (sid: string, version: string) => {
        const k = `${sid}\0${version}`;
        let s = map.get(k);
        if (!s) map.set(k, (s = { skillId: sid, version, loads: 0, runsSucceeded: 0, runsFailed: 0, feedback: {} }));
        return s;
      };
      for (const r of db.all<{ skill_id: string; version: string; n: number; last: string }>(`SELECT skill_id, version, COUNT(*) AS n, MAX(at) AS last FROM skill_loads${where} GROUP BY skill_id, version`, params)) {
        const s = entry(r.skill_id, r.version);
        s.loads = r.n;
        s.lastUsedAt = r.last;
      }
      for (const r of db.all<{ skill_id: string; version: string; ok: number; n: number }>(
        `SELECT l.skill_id, l.version, SUM(o.succeeded) AS ok, COUNT(*) AS n FROM skill_loads l JOIN skill_run_outcomes o ON o.run_id = l.run_id${id ? " WHERE l.skill_id = ?" : ""} GROUP BY l.skill_id, l.version`, params)) {
        const s = entry(r.skill_id, r.version);
        s.runsSucceeded = r.ok;
        s.runsFailed = r.n - r.ok;
      }
      for (const r of db.all<{ skill_id: string; version: string; verdict: SkillFeedback["verdict"]; n: number }>(`SELECT skill_id, version, verdict, COUNT(*) AS n FROM skill_feedback${where} GROUP BY skill_id, version, verdict`, params)) {
        entry(r.skill_id, r.version).feedback[r.verdict] = r.n;
      }
      for (const rec of records.values()) {
        if (id && rec.id !== id) continue;
        if (![...map.values()].some((s) => s.skillId === rec.id)) entry(rec.id, rec.meta.version);
      }
      return [...map.values()].sort((a, b) => a.skillId.localeCompare(b.skillId) || Number(b.version) - Number(a.version));
    },

    install,

    async create(input: CreateSkillInput, actor: string) {
      const name = typeof input?.name === "string" ? input.name : "";
      const id = toSkillId(name);
      if (!id) return fail("skill-name-required", 400);
      if (RESERVED_NAME.test(id)) return fail("reserved-name", 400, { skill: id });
      if (typeof input.description !== "string" || !input.description.trim()) return fail("skill-description-required", 400);
      if (typeof input.body !== "string") return fail("invalid-field", 400, { field: "body" });
      return locks.run(`skill:${id}`, async () => {
        if (records.has(id)) return fail("skill-exists", 409, { skill: id });
        // Only the person may make a skill mandatory for a task type; an agent or the learning loop never can.
        const person = isPersonActor(actor);
        const fm = withTeambotFields({ name: id, description: input.description.trim() }, {
          requiredForTaskTypes: person ? (input.requiredForTaskTypes ?? []).filter((t) => typeof t === "string" && t.trim()) : [],
          requiresTools: (input.requiresTools ?? []).filter((t) => typeof t === "string" && t.trim()),
          triggers: { should: input.triggers?.should ?? [], shouldNot: input.triggers?.shouldNot ?? [] },
        });
        const content = composeSkillMd(fm, input.body);
        if (Buffer.byteLength(content) > opts.maxSkillBytes) return fail("skill-too-large", 413, { skill: id });
        const scan = report(id, scanBytes(Buffer.from(content), "SKILL.md"), iso());
        storeScan(scan);
        if (scan.verdict === "block") return { scan };
        const dir = homeDirFor(id);
        if (existsSync(join(dir, "SKILL.md"))) return fail("skill-exists-on-disk", 409, { skill: id });
        mkdirSync(dir, { recursive: true });
        writeAtomic(join(dir, "SKILL.md"), content);
        const rec: SkillRecord = {
          id, dir, origin: "home", source: { kind: person ? "user" : "agent-created" }, trust: "own-result", contentHash: sha256(content),
          folderHash: contentDigest(dir), overrides: scan.verdict === "warn" ? { status: "quarantine" } : {}, createdAt: iso(), meta: undefined as unknown as SkillMeta,
        };
        addVersion(id, content, "active", actor, msg.t("note.created"), { files: new Map() });
        rebuild(rec);
        system(scan.verdict === "warn" ? "warn" : "info", "created", { skill: id, actor, verdict: scan.verdict });
        return { meta: rec.meta, scan };
      });
    },

    async proposeVersion(skillId, newBody, rationale) {
      const rec = getRec(skillId);
      return locks.run(`skill:${rec.id}`, async () => {
        if (rec.meta.status === "archived" || rec.meta.status === "disabled") return fail("skill-inactive", 409, { skill: rec.id, status: rec.meta.status });
        const active = activeRow(rec.id) ?? fail("no-active-version", 409, { skill: rec.id });
        if (typeof newBody !== "string") return fail("invalid-field", 400, { field: "body" });
        if (Buffer.byteLength(newBody) > opts.maxSkillBytes) return fail("skill-too-large", 413, { skill: rec.id });
        let content: string;
        if (newBody.trimStart().startsWith("---")) {
          const p = parseSkillMd(newBody);
          const current = parseSkillMd(active.content).frontmatter;
          // metadata.teambot (required task types, tools, pinned, trigger evals) is governance: a proposal may change
          // the description and body, never the rules the engine enforces or the tests it is judged by.
          const { metadata, ...rest } = p.frontmatter;
          const meta = isRecord(metadata) ? { ...metadata } : {};
          delete meta.teambot;
          if (isRecord(current.metadata) && current.metadata.teambot !== undefined) meta.teambot = current.metadata.teambot;
          content = composeSkillMd({ ...rest, name: current.name ?? rec.id, ...(Object.keys(meta).length ? { metadata: meta } : {}) }, p.body);
        } else content = replaceBody(active.content, newBody);
        const same = (x: string, y: string) => parseSkillMd(x).body.trim() === parseSkillMd(y).body.trim() && JSON.stringify(parseSkillMd(x).frontmatter) === JSON.stringify(parseSkillMd(y).frontmatter);
        if (sha256(content) === active.content_hash || same(content, active.content)) return rec.meta;
        const files = filesOf(active);
        const keep = files ? { files } : {};
        const reject = (note: string) => {
          const row = addVersion(rec.id, content, "rejected", "agent", rationale, { note, ...keep });
          versionEvent(rec.id, row.version, "rejected", note);
          return rec.meta;
        };
        if (Buffer.byteLength(content) > opts.maxSkillBytes) return reject(msg.t("note.tooLarge", { bytes: Buffer.byteLength(content) }));
        if (!parseSkillMd(content).body.trim()) return reject(msg.t("note.emptyBody"));
        const introduced: Finding[] = introducedFindings(scanBytes(Buffer.from(active.content), "SKILL.md"), scanBytes(Buffer.from(content), "SKILL.md"));
        const verdict = verdictOf(introduced);
        const rules = (sev: string) => introduced.filter((f) => f.severity === sev).map((f) => f.ruleId ?? f.rule).join(", ");
        if (verdict === "block") return reject(msg.t("note.scanBlocked", { rules: rules("critical") }));
        const before = await evalWith(rec, active.content);
        const after = await evalWith(rec, content);
        if (after.passed < before.passed) return reject(msg.t("note.evalsWorse", { after: after.passed, before: before.passed, total: after.total }));
        if (rec.meta.pinned || verdict === "warn") {
          const note = rec.meta.pinned ? msg.t("note.pinnedWaits") : msg.t("note.scanWarn", { rules: rules("high") });
          const row = addVersion(rec.id, content, "proposed", "agent", rationale, { note, ...keep });
          if (verdict === "warn") notifier?.notify({ title: msg.t("review.title"), body: msg.t("review.body", { skill: rec.id }), priority: "normal", reason: "needs-you" });
          versionEvent(rec.id, row.version, "proposed", note);
          return rec.meta;
        }
        const note = msg.t("note.shadowStarted", { passed: after.passed, total: after.total });
        const old = rowWithStatus(rec.id, "shadow");
        const row = addVersion(rec.id, content, "shadow", "agent", rationale, { note, ...keep });
        if (old) {
          const replaced = msg.t("note.replacedByVersion", { version: row.version });
          setVersionStatus(rec.id, old.version, "replaced", replaced);
          versionEvent(rec.id, old.version, "rejected", replaced);
        }
        versionEvent(rec.id, row.version, "shadow", note);
        return rec.meta;
      });
    },

    async act(skillId, action: SkillAction) {
      const rec = getDirect(skillId);
      // Waits for a proposal of this skill that is still being evaluated, so both see one consistent active version.
      return locks.run(`skill:${rec.id}`, async () => actNow(rec, action));
    },

    async curate() {
      const cutoff = new Date(now().getTime() - opts.proposalTtlDays * DAY).toISOString();
      db.run("UPDATE skill_proposals SET status = 'expired', decided_at = ? WHERE status = 'pending' AND created_at < ?", [iso(), cutoff]);
      let archived = 0;
      let proposals = 0;
      let merged = 0;
      const active = [...records.values()].filter(isActive);

      // Archiving needs to know every routine and agent; without them a skill in use could be archived.
      if (deps.scheduler && deps.agents) {
        const protectedIds = new Set<string>();
        for (const r of active) {
          const managed = r.source.kind !== "builtin" && r.source.kind !== "user";
          if (!managed || r.meta.pinned || r.meta.requiredForTaskTypes.length || r.probation || rowWithStatus(r.id, "shadow")) protectedIds.add(r.id);
        }
        for (const a of deps.agents.list()) for (const s of a.skills) {
          const r = resolveRecord(s);
          if (r) protectedIds.add(r.id);
        }
        for (const routine of deps.scheduler.routines()) {
          const text = `${routine.name}\n${routine.instruction}\n${routine.job ? JSON.stringify(routine.job.payload) : ""}`;
          for (const r of active) {
            if (wordIn(text, r.id)) protectedIds.add(r.id);
            if (routine.taskType && r.meta.requiredForTaskTypes.includes(routine.taskType)) protectedIds.add(r.id);
          }
        }
        const limit = now().getTime() - opts.archiveAfterDays * DAY;
        for (const r of active) {
          if (protectedIds.has(r.id)) continue;
          const last = db.get<{ at: string | null }>("SELECT MAX(at) AS at FROM skill_loads WHERE skill_id = ?", [r.id])?.at;
          if (Date.parse(r.createdAt) > limit || (last && Date.parse(last) > limit)) continue;
          r.overrides.status = "archived";
          rebuild(r);
          archived++;
          system("info", "archived", { skill: r.id, days: opts.archiveAfterDays });
        }
      }

      const candidates = [...records.values()].filter((r) => isActive(r) && !r.meta.pinned);
      const firstChunks = candidates.map((r) => ({ id: r.id, text: chunkText(embedText(r, activeContent(r)), opts.chunkChars)[0] ?? "" }));
      let vectors = new Map<string, number[]>();
      if (models && firstChunks.length) {
        try {
          const res = await router.passageVectors(firstChunks);
          vectors = new Map([...res.vectors].flatMap(([id, v]) => (v[0] ? [[id, v[0]] as const] : [])));
        } catch {
          vectors.clear();
        }
      }
      for (let i = 0; i < firstChunks.length; i++) {
        for (let j = i + 1; j < firstChunks.length; j++) {
          const a = firstChunks[i]!;
          const b = firstChunks[j]!;
          const va = vectors.get(a.id);
          const vb = vectors.get(b.id);
          const sim = va && vb ? cosine(va, vb) : (lexicalRank(a.text, [b]).at(0)?.score ?? 0);
          const threshold = va && vb ? opts.duplicateThreshold : Math.max(opts.duplicateThreshold, 0.85);
          if (sim < threshold) continue;
          const ids = [a.id, b.id].sort();
          if (addProposal("merge", ids, ids.join("|"), msg.t("proposal.duplicates", { a: ids[0]!, b: ids[1]! }), { similarity: Math.round(sim * 1000) / 1000, mode: va && vb ? "embedding" : "lexical", loads: { [a.id]: loadCount(a.id), [b.id]: loadCount(b.id) } })) proposals++;
        }
      }

      for (const r of active) {
        const v = r.meta.version;
        const fb = db.all<{ verdict: string; n: number }>("SELECT verdict, COUNT(*) AS n FROM skill_feedback WHERE skill_id = ? AND version = ? GROUP BY verdict", [r.id, v]);
        const total = fb.reduce((s, x) => s + x.n, 0);
        const negative = fb.filter((x) => (NEGATIVE as readonly string[]).includes(x.verdict)).reduce((s, x) => s + x.n, 0);
        const o = outcomeCounts(r.id, v);
        const badFeedback = total >= 3 && negative / total >= 0.5;
        const badOutcomes = o.total >= opts.shadowMinRuns && (o.total - o.ok) / o.total >= 0.6;
        if (!badFeedback && !badOutcomes) continue;
        const reasons = db.all<{ reason: string }>("SELECT reason FROM skill_feedback WHERE skill_id = ? AND version = ? AND verdict IN ('did-not-work', 'bad', 'outdated') ORDER BY at DESC LIMIT 3", [r.id, v]).map((x) => x.reason);
        const reason = badFeedback ? msg.t("proposal.badFeedback", { negative, total, version: v }) : msg.t("proposal.badOutcomes", { failed: o.total - o.ok, total: o.total, version: v });
        if (addProposal("improve", [r.id], `${r.id}@${v}`, reason, { feedback: Object.fromEntries(fb.map((x) => [x.verdict, x.n])), runs: o, reasons })) proposals++;
      }

      if (opts.autoMerge && models) {
        const pending = db.all<ProposalRow>("SELECT * FROM skill_proposals WHERE kind = 'merge' AND status = 'pending' ORDER BY created_at LIMIT ?", [opts.maxMergesPerRun]);
        for (const p of pending) if ((await applyMerge(p.id)).ok) merged++;
      }
      pruneEmbeddings();
      pruneHistory();
      if (archived || proposals) {
        notifier?.notify({ title: msg.t("curate.title"), body: msg.t("curate.body", { archived, proposals }), priority: "low", reason: "summary" });
      }
      return { merged, archived, proposals };
    },

    async readReference(skillId, relPath, runId?: string) {
      const rec = getRec(skillId);
      const rel = normalize(String(relPath)).split(sep).join("/");
      if (!inSupportDir(rel) || rel.split("/").includes("..")) return fail("reference-outside", 400, { dirs: SUPPORT_DIRS.join(", ") });
      const loaded = runId ? db.get<{ version: string }>("SELECT version FROM skill_loads WHERE run_id = ? AND skill_id = ?", [runId, rec.id]) : undefined;
      const row = loaded ? versionRow(rec.id, Number(loaded.version)) : undefined;
      const clip = (text: string) => (text.length > 200_000 ? `${text.slice(0, 200_000)}\n…` : text);
      if (row?.has_files) {
        const blob = db.get<{ content: Uint8Array }>("SELECT b.content FROM skill_version_files f JOIN skill_blobs b ON b.hash = f.hash WHERE f.skill_id = ? AND f.version = ? AND f.path = ?", [rec.id, row.version, rel]);
        if (!blob) return fail("reference-not-found", 404, { skill: rec.id, path: relPath });
        if (blob.content.byteLength > MAX_REFERENCE_BYTES) return fail("reference-too-large", 413, { path: relPath });
        return clip(Buffer.from(blob.content).toString("utf8"));
      }
      const full = resolve(rec.dir, rel);
      if (!full.startsWith(resolve(rec.dir) + sep) || !existsSync(full)) return fail("reference-not-found", 404, { skill: rec.id, path: relPath });
      // Resolve links too: a symlink inside references/ must not reach files outside the skill.
      const real = realpathSync(full);
      if (!real.startsWith(realpathSync(rec.dir) + sep) || !statSync(real).isFile()) return fail("reference-not-found", 404, { skill: rec.id, path: relPath });
      if (statSync(real).size > MAX_REFERENCE_BYTES) return fail("reference-too-large", 413, { path: relPath });
      return clip(readFileSync(real, "utf8"));
    },

    indexText(offer) {
      const s = sections(prompts.get("index"));
      const line = (id: string) => {
        const m = records.get(id)?.meta;
        if (!m) return "";
        const d = m.description.length > 200 ? `${m.description.slice(0, 197).replace(/\s\S*$/, "")}…` : m.description;
        return `- \`${id}\`: ${d}`;
      };
      const parts = [s.get("header") ?? ""];
      const block = (key: string, ids: string[]) => {
        const lines = ids.map(line).filter(Boolean);
        if (lines.length) parts.push(`${s.get(key) ?? ""}\n${lines.join("\n")}`);
      };
      block("required", offer.required);
      block("fixed", offer.fixed);
      block("suggested", offer.suggested.map((x) => x.skillId));
      return parts.length > 1 ? parts.join("\n\n") : "";
    },

    versions(skillId) {
      const rec = getRec(skillId);
      return db.all<VersionRow>("SELECT * FROM skill_versions WHERE skill_id = ? ORDER BY version DESC", [rec.id]).map((r) => ({
        skillId: r.skill_id, version: String(r.version), status: r.status, author: r.author, rationale: r.rationale, contentHash: r.content_hash,
        files: filePaths(r), createdAt: r.created_at, ...(r.decided_at ? { decidedAt: r.decided_at } : {}), ...(r.note ? { note: r.note } : {}),
      }));
    },

    diff(skillId, fromVersion, toVersion) {
      const rec = getRec(skillId);
      const a = versionRow(rec.id, Number(fromVersion)) ?? fail("version-not-found", 404, { skill: rec.id, version: fromVersion });
      const b = versionRow(rec.id, Number(toVersion)) ?? fail("version-not-found", 404, { skill: rec.id, version: toVersion });
      return unifiedDiff(a.content, b.content, `${rec.id}@${fromVersion}`, `${rec.id}@${toVersion}`);
    },

    restore(skillId, version) {
      const rec = getRec(skillId);
      const old = versionRow(rec.id, Number(version)) ?? fail("version-not-found", 404, { skill: rec.id, version });
      const note = msg.t("note.restored", { version });
      const files = filesOf(old);
      const row = addVersion(rec.id, old.content, "active", "user", note, files ? { files } : {});
      dropPending(rec, msg.t("note.replacedBy", { reason: note }));
      writeVersion(rec, row);
      rebuild(rec);
      versionEvent(rec.id, row.version, "restored", note);
      return rec.meta;
    },

    promote(skillId, version) {
      const rec = getRec(skillId);
      const row = versionRow(rec.id, Number(version));
      if (!row || !["proposed", "shadow"].includes(row.status)) return fail("not-a-proposal", 409, { skill: rec.id, version });
      return promoteRow(rec, row);
    },

    update: (skillId, patch) => update(getDirect(skillId), patch),

    scan(skillId) {
      const rec = getRec(skillId);
      const rep = scanDir(rec.dir, rec.id, iso());
      storeScan(rep);
      return rep;
    },

    async evalTriggers(skillId) {
      const rec = getRec(skillId);
      return evalWith(rec, activeContent(rec));
    },

    proposals: (status) => db.all<ProposalRow>(`SELECT * FROM skill_proposals${status ? " WHERE status = ?" : ""} ORDER BY created_at DESC`, status ? [status] : []).map(proposalFrom),
    applyMerge,
    dismissProposal(id) {
      db.run("UPDATE skill_proposals SET status = 'dismissed', decided_at = ? WHERE id = ? AND status = 'pending'", [iso(), id]);
    },

    async searchCatalog(query, limit = 10) {
      const q = query.trim();
      if (!q) return [];
      const o = fetchOptions();
      const settled = await Promise.allSettled([searchSkillsSh(o, q, limit), searchClawHub(o, q, limit)]);
      const hits: CatalogHit[] = settled.flatMap((s) => (s.status === "fulfilled" ? s.value : []));
      return hits.sort((a, b) => (b.installs ?? 0) - (a.installs ?? 0)).slice(0, limit);
    },

    async compareCandidate(source, againstSkillId) {
      const target = getRec(againstSkillId);
      const staging = join(skillsHome, ".staging", newId("cmp"));
      try {
        await fetchSkill(source, staging, { ...fetchOptions(), isCurrent: () => false });
        const { content, frontmatter } = stagedSkill(staging);
        const scan = scanDir(staging, target.id, iso());
        const f = teambotFields(parseSkillMd(activeContent(target)).frontmatter);
        const pool = [...records.values()].filter((r) => isActive(r) || r.id === target.id);
        const docs = pool.map((r) => (r.id === target.id ? { id: r.id, text: embedTextOf(staging, r.id, content) } : { id: r.id, text: embedText(r, activeContent(r)) }));
        const cand = await routeEval(target.id, f.triggers.should, f.triggers.shouldNot, docs);
        const cur = await evalWith(target, activeContent(target));
        const result: CandidateReport = {
          ref: source.ref, against: target.id, scan,
          candidate: { passed: cand.passed, total: cand.total }, current: { passed: cur.passed, total: cur.total },
          better: scan.verdict === "clean" && cand.total > 0 && cand.passed >= cur.passed,
          ...(str(frontmatter.name) ? { name: str(frontmatter.name) } : {}), ...(str(frontmatter.description) ? { description: str(frontmatter.description) } : {}),
        };
        return result;
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    },

    watch() {
      mkdirSync(skillsHome, { recursive: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const fire = () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = undefined;
          try {
            refresh();
          } catch (err) {
            system("warn", "watchFailed", { error: (err as Error).message });
          }
        }, opts.watchDebounceMs);
      };
      const watchers = [builtinDir, skillsHome].filter((d, i, all) => existsSync(d) && all.indexOf(d) === i).map((dir) => {
        const w = watchFolder(dir, { recursive: true }, (_event, file) => {
          const name = String(file ?? "");
          if (name.startsWith(".staging") || name.endsWith(".tmp")) return;
          fire();
        });
        w.on("error", (err) => system("warn", "watchFailed", { error: err.message }));
        return w;
      });
      const stop = () => {
        if (timer) clearTimeout(timer);
        for (const w of watchers) w.close();
        stops.delete(stop);
      };
      stops.add(stop);
      return stop;
    },

    close() {
      for (const stop of [...stops]) stop();
      unsubscribe?.();
    },
  };

  refresh();
  return service;
}
