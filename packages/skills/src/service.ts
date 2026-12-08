// Curation rules and progressive disclosure ported from Hermes Agent agent/curator.py, tools/skill_usage.py and
// tools/skills_tool.py (MIT License, Copyright (c) 2025 Nous Research). See THIRD_PARTY_NOTICES.md.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, normalize, relative, resolve, sep } from "node:path";
import {
  newId, SkillFeedback, SkillMeta, type AgentDefinition, type SkillOffer, type SkillScanReport, type SkillStats, type Trust,
} from "@teambot/contracts";
import { teambotHome } from "@teambot/store";
import { unifiedDiff } from "./diff.ts";
import { composeSkillMd, parseSkillMd, sha256, str, teambotFields, toSkillId, withTeambotFields } from "./frontmatter.ts";
import { fetchSkill } from "./installer.ts";
import { chunkText, cosine, EmbeddingRouter, lexicalRank, type RankDoc } from "./router.ts";
import { introducedFindings, report, scanBytes, scanDir, verdictOf, type ScanReport } from "./scanner.ts";
import { migrate, type ProposalRow, type VersionRow, type VersionStatus } from "./store.ts";
import { DEFAULT_BUILTIN_DIR, DEFAULT_PROMPTS_DIR, Messages, Prompts, sections } from "./text.ts";
import {
  DEFAULT_OPTIONS, type CreateSkillInput, type CurationProposal, type MetaPatch, type SkillServiceDeps, type SkillVersion,
  type TeamBotSkillService, type TriggerEvalReport, type TriggerEvalResult,
} from "./types.ts";

interface SkillRecord {
  id: string;
  dir: string;
  origin: "builtin" | "home";
  source: SkillMeta["source"];
  trust: Trust;
  /** Hash of the SKILL.md last read from or written to disk. */
  contentHash: string;
  overrides: MetaPatch;
  /** Set when this skill was merged into another; loads and offers follow it. */
  supersededBy?: string;
  probation?: { version: string; since: string; baselineRate: number; previousVersion: string };
  createdAt: string;
  meta: SkillMeta;
}

const SUPPORT_DIRS = ["references", "scripts", "assets", "templates"];
const TRUSTED_REPOS = new Set(["anthropics/skills", "openai/skills", "huggingface/skills"]);
const NEGATIVE = ["did-not-work", "bad", "outdated"] as const;

const pct = (x: number): number => Math.round(x * 100);
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** Windows cannot create folders with these names. */
const RESERVED_NAME = /^(?:con|prn|aux|nul|com\d|lpt\d)$/;
const MAX_REFERENCE_BYTES = 1024 * 1024;
const wordIn = (text: string, id: string): boolean => new RegExp(`(^|[^a-z0-9-])${id.replace(/[-]/g, "\\-")}([^a-z0-9-]|$)`, "i").test(text);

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

export function createSkillService(deps: SkillServiceDeps): TeamBotSkillService {
  const { db, bus, models, notifier } = deps;
  const opts = { ...DEFAULT_OPTIONS, ...deps.options };
  const now = () => (deps.now ? deps.now() : new Date());
  const nowIso = () => now().toISOString();
  const home = deps.home ?? teambotHome();
  const skillsHome = join(home, "skills");
  const builtinDir = deps.builtinDir ?? DEFAULT_BUILTIN_DIR;
  const prompts = new Prompts(deps.promptsDir ?? DEFAULT_PROMPTS_DIR);
  const msg = new Messages(deps.locale ?? "nl");
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const router = new EmbeddingRouter(db, models, opts.chunkChars);

  migrate(db);
  const records = new Map<string, SkillRecord>();
  for (const row of db.all<{ json: string }>("SELECT json FROM skills")) {
    const rec = JSON.parse(row.json) as SkillRecord;
    records.set(rec.id, rec);
  }

  // ── persistence helpers ──────────────────────────────────────────────────────────────
  const save = (rec: SkillRecord) => {
    records.set(rec.id, rec);
    db.run("INSERT INTO skills (id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at", [rec.id, JSON.stringify(rec), nowIso()]);
  };
  const versionRow = (id: string, version: number) => db.get<VersionRow>("SELECT * FROM skill_versions WHERE skill_id = ? AND version = ?", [id, version]);
  const rowWithStatus = (id: string, status: VersionStatus) => db.get<VersionRow>("SELECT * FROM skill_versions WHERE skill_id = ? AND status = ? ORDER BY version DESC LIMIT 1", [id, status]);
  const activeRow = (id: string) => rowWithStatus(id, "active");
  const setVersionStatus = (id: string, version: number, status: VersionStatus, note?: string) =>
    db.run("UPDATE skill_versions SET status = ?, decided_at = ?, note = COALESCE(?, note) WHERE skill_id = ? AND version = ?", [status, nowIso(), note ?? null, id, version]);
  const addVersion = (id: string, content: string, status: VersionStatus, author: string, rationale: string, note?: string): VersionRow => {
    const next = (db.get<{ v: number | null }>("SELECT MAX(version) AS v FROM skill_versions WHERE skill_id = ?", [id])?.v ?? 0) + 1;
    if (status === "active") db.run("UPDATE skill_versions SET status = 'superseded', decided_at = ? WHERE skill_id = ? AND status = 'active'", [nowIso(), id]);
    db.run(
      "INSERT INTO skill_versions (skill_id, version, content, content_hash, status, author, rationale, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [id, next, content, sha256(content), status, author, rationale, nowIso(), note ?? null],
    );
    return versionRow(id, next)!;
  };
  const storeScan = (rep: SkillScanReport) => db.run("INSERT INTO skill_scans (skill_id, json, scanned_at) VALUES (?, ?, ?)", [rep.skillId, JSON.stringify(rep), rep.scannedAt]);
  const system = (level: "info" | "warn", message: string) => bus?.publish({ type: "system", data: { level, message } });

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
      triggers: f.triggers,
      updatedAt: nowIso(),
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

  /** Writes the active content to disk. Built-in skills are copied to TEAMBOT_HOME first; the repo stays read-only. */
  const writeToDisk = (rec: SkillRecord, content: string) => {
    if (rec.origin === "builtin") {
      const target = homeDirFor(rec.id);
      if (!existsSync(target)) cpSync(rec.dir, target, { recursive: true });
      rec.dir = target;
      rec.origin = "home";
    }
    mkdirSync(rec.dir, { recursive: true });
    writeAtomic(join(rec.dir, "SKILL.md"), content);
    rec.contentHash = sha256(content);
  };

  /**
   * A new active version that did not come from the shadow (install update, disk edit, restore, promote, merge)
   * ends any running shadow and probation: both were measured against the version that is no longer active, and
   * promoting the old shadow would silently undo the new content.
   */
  const dropPending = (rec: SkillRecord, note: string) => {
    const shadow = rowWithStatus(rec.id, "shadow");
    if (shadow) setVersionStatus(rec.id, shadow.version, "replaced", note);
    rec.probation = undefined;
  };

  const resolveRecord = (id: string): SkillRecord | undefined => {
    let rec = records.get(id) ?? records.get(toSkillId(id));
    for (let hops = 0; rec?.supersededBy && rec.meta.status === "archived" && hops < 5; hops++) rec = records.get(rec.supersededBy);
    return rec;
  };

  // ── discovery ────────────────────────────────────────────────────────────────────────
  const discover = (root: string, origin: SkillRecord["origin"], found: Map<string, { dir: string; origin: SkillRecord["origin"] }>, depth = 0) => {
    if (!existsSync(root) || depth > 3) return;
    for (const name of readdirSync(root).sort()) {
      if (name.startsWith(".") || name.startsWith("_") || SUPPORT_DIRS.includes(name)) continue;
      const dir = join(root, name);
      try {
        if (!statSync(dir).isDirectory()) continue;
        const file = join(dir, "SKILL.md");
        if (existsSync(file)) {
          const { frontmatter } = parseSkillMd(readFileSync(file, "utf8"));
          const id = toSkillId(str(frontmatter.name) || name);
          if (id && !(found.get(id)?.origin === origin)) found.set(id, { dir, origin });
        } else discover(dir, origin, found, depth + 1);
      } catch (err) {
        system("warn", `skills: cannot read ${dir}: ${(err as Error).message}`);
      }
    }
  };

  const refresh = () => {
    const found = new Map<string, { dir: string; origin: SkillRecord["origin"] }>();
    discover(builtinDir, "builtin", found);
    discover(skillsHome, "home", found);
    for (const [id, loc] of found) {
      const content = readFileSync(join(loc.dir, "SKILL.md"), "utf8");
      const hash = sha256(content);
      const stored = records.has(id) ? undefined : db.get<{ json: string }>("SELECT json FROM skills WHERE id = ?", [id]);
      let rec = records.get(id) ?? (stored ? (JSON.parse(stored.json) as SkillRecord) : undefined);
      const scanIfUntrusted = (r: SkillRecord) => {
        if (loc.origin === "builtin") return;
        const rep = scanDir(loc.dir, id, nowIso());
        storeScan(rep);
        if (rep.verdict === "block") r.overrides.status = "quarantine";
      };
      if (!rec) {
        rec = {
          id, dir: loc.dir, origin: loc.origin,
          source: loc.origin === "builtin" ? { kind: "builtin" } : { kind: "user" },
          trust: loc.origin === "builtin" ? "official" : "own-result",
          contentHash: hash, overrides: {}, createdAt: nowIso(), meta: undefined as unknown as SkillMeta,
        };
        if (!activeRow(id) || activeRow(id)!.content_hash !== hash) addVersion(id, content, "active", loc.origin === "builtin" ? "builtin" : "disk", "");
        scanIfUntrusted(rec);
      } else {
        rec.dir = loc.dir;
        rec.origin = loc.origin;
        if (rec.contentHash !== hash && activeRow(id)?.content_hash !== hash) {
          addVersion(id, content, "active", "disk", "changed on disk");
          dropPending(rec, "skill changed on disk");
          scanIfUntrusted(rec);
        }
      }
      rec.contentHash = hash;
      rec.meta = buildMeta(rec, content);
      save(rec);
    }
    // The stored record stays: a folder that comes back keeps its pin, quarantine and successor.
    for (const id of [...records.keys()]) if (!found.has(id)) records.delete(id);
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

  const embedText = (rec: SkillRecord, content: string): string => {
    const { frontmatter, body } = parseSkillMd(content);
    let text = `${str(frontmatter.name) || rec.id}\n${str(frontmatter.description)}\n\n${body}`;
    for (const ref of linkedFiles(rec.dir).filter((f) => f.startsWith("references/") && f.endsWith(".md"))) {
      if (text.length >= opts.maxEmbedChars) break;
      text += `\n\n${readFileSync(join(rec.dir, ref), "utf8")}`;
    }
    return text.slice(0, opts.maxEmbedChars);
  };

  const isActive = (r: SkillRecord) => r.meta.status === "active";
  const docsFor = (recs: SkillRecord[], overrides = new Map<string, string>()): RankDoc[] =>
    recs.map((r) => ({ id: r.id, text: embedText(r, overrides.get(r.id) ?? activeContent(r)) }));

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
      db.run("UPDATE skill_versions SET status = 'superseded', decided_at = ? WHERE skill_id = ? AND status = 'active'", [nowIso(), rec.id]);
      setVersionStatus(rec.id, row.version, "active", note);
    });
    writeToDisk(rec, row.content);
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
    if (sRate >= aRate) {
      activate(rec, shadow, `promoted from shadow: ${pct(sRate)}% vs ${pct(aRate)}%`);
      rec.probation = { version: String(shadow.version), since: nowIso(), baselineRate: aRate, previousVersion: String(active.version) };
      save(rec);
      system("info", `skill ${rec.id}: version ${shadow.version} promoted (${pct(sRate)}% vs ${pct(aRate)}%)`);
    } else {
      setVersionStatus(rec.id, shadow.version, "rejected", `shadow ${pct(sRate)}% < active ${pct(aRate)}%`);
      system("info", `skill ${rec.id}: shadow version ${shadow.version} rejected (${pct(sRate)}% vs ${pct(aRate)}%)`);
    }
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
      db.tx(() => {
        setVersionStatus(rec.id, Number(p.version), "rolled-back", `regression: ${pct(rate)}% vs ${pct(p.baselineRate)}%`);
        setVersionStatus(rec.id, prev.version, "active", "restored after regression");
      });
      writeToDisk(rec, prev.content);
      rec.probation = undefined;
      rebuild(rec);
      system("warn", `skill ${rec.id}: version ${p.version} rolled back to ${p.previousVersion} (${pct(rate)}% vs ${pct(p.baselineRate)}%)`);
      notifier?.notify({ title: msg.t("rollback.title", vars), body: msg.t("rollback.body", vars), priority: "normal", reason: "important-change" });
    } else if (o.total >= opts.probationRuns) {
      rec.probation = undefined;
      save(rec);
    }
  };

  const recordOutcome = (runId: string, succeeded: boolean) => {
    const loads = db.all<{ skill_id: string; version: string }>("SELECT skill_id, version FROM skill_loads WHERE run_id = ?", [runId]);
    if (!loads.length) return;
    db.run("INSERT OR REPLACE INTO skill_run_outcomes (run_id, succeeded, at) VALUES (?, ?, ?)", [runId, succeeded ? 1 : 0, nowIso()]);
    for (const l of loads) {
      const rec = records.get(l.skill_id);
      if (!rec) continue;
      if (rec.probation?.version === l.version) evaluateProbation(rec);
      evaluateShadow(rec);
    }
  };

  const unsubscribe = bus?.subscribe(
    (e) => {
      if (e.type !== "run.finished") return;
      if (e.data.status === "succeeded") recordOutcome(e.data.id, true);
      else if (e.data.status === "failed") recordOutcome(e.data.id, false);
    },
    (e) => e.type === "run.finished",
  );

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
      [newId("skp"), kind, JSON.stringify(skillIds), pairKey, reason, JSON.stringify(evidence), nowIso()]);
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
  const loadCount = (id: string) => db.get<{ n: number }>("SELECT COUNT(*) AS n FROM skill_loads WHERE skill_id = ?", [id])?.n ?? 0;

  const generateMerge = async (keeper: SkillRecord, absorbed: SkillRecord): Promise<string> => {
    if (!models) throw new Error("no model available to write the merged skill");
    const text = `<skill id="${keeper.id}">\n${activeContent(keeper)}\n</skill>\n\n<skill id="${absorbed.id}">\n${activeContent(absorbed)}\n</skill>`;
    const res = await models.generate({ role: "cheap", system: prompts.get("merge"), messages: [{ role: "user", parts: [{ type: "text", text }] }], maxOutputTokens: 6000 });
    return res.text.trim().replace(/^```(?:markdown|md)?\s*\n/, "").replace(/\n```\s*$/, "");
  };

  const applyMerge = async (proposalId: string, mergedContent?: string) => {
    const row = db.get<ProposalRow>("SELECT * FROM skill_proposals WHERE id = ?", [proposalId]);
    if (!row || row.kind !== "merge" || row.status !== "pending") return { ok: false, reasons: ["not a pending merge proposal"] };
    const [a, b] = (JSON.parse(row.skill_ids) as string[]).map((id) => records.get(id));
    if (!a || !b || !isActive(a) || !isActive(b)) return { ok: false, reasons: ["both skills must exist and be active"] };
    if (a.meta.pinned || b.meta.pinned) return { ok: false, reasons: ["pinned skills are never merged automatically"] };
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
    if (!parsed.body.trim()) reasons.push("merged skill has no body");
    if (Buffer.byteLength(content) > opts.maxSkillBytes) reasons.push("merged skill is too large");
    const introduced = introducedFindings([...scanBytes(Buffer.from(activeContent(keeper)), "SKILL.md"), ...scanBytes(Buffer.from(activeContent(absorbed)), "SKILL.md")], scanBytes(Buffer.from(content), "SKILL.md"));
    if (verdictOf(introduced) !== "clean") reasons.push(`merge introduces security findings: ${introduced.filter((f) => f.severity === "critical" || f.severity === "high").map((f) => f.ruleId).join(", ")}`);
    if (!should.length) reasons.push("neither skill has trigger examples, so the merge cannot be verified");
    else {
      const pool = [...records.values()].filter((r) => isActive(r) && r.id !== absorbed.id);
      const ev = await routeEval(keeper.id, should, shouldNot, docsFor(pool, new Map([[keeper.id, content]])));
      const failed = ev.results.filter((r) => !r.ok);
      if (failed.length) reasons.push(`trigger evals failed for: ${failed.map((r) => r.prompt).join(" | ")}`);
    }
    if (reasons.length) {
      db.run("UPDATE skill_proposals SET note = ? WHERE id = ?", [reasons.join("; "), proposalId]);
      return { ok: false, reasons };
    }
    // The checks above awaited the model and the router; another call may have applied or changed things meanwhile.
    const still = db.get<{ status: string }>("SELECT status FROM skill_proposals WHERE id = ?", [proposalId]);
    if (still?.status !== "pending" || !isActive(keeper) || !isActive(absorbed) || keeper.meta.pinned || absorbed.meta.pinned) {
      return { ok: false, reasons: ["the proposal or one of its skills changed during verification"] };
    }
    addVersion(keeper.id, content, "active", "curator-merge", `merged ${absorbed.id} into ${keeper.id}`);
    dropPending(keeper, `replaced by merge with ${absorbed.id}`);
    writeToDisk(keeper, content);
    // User overrides win over the file, so they must carry the absorbed skill's duties too.
    if (keeper.overrides.requiredForTaskTypes) keeper.overrides.requiredForTaskTypes = union(keeper.overrides.requiredForTaskTypes, absorbed.meta.requiredForTaskTypes);
    if (keeper.overrides.requiresTools) keeper.overrides.requiresTools = union(keeper.overrides.requiresTools, absorbed.meta.requiresTools);
    rebuild(keeper);
    dropPending(absorbed, `merged into ${keeper.id}`);
    absorbed.overrides.status = "archived";
    absorbed.supersededBy = keeper.id;
    rebuild(absorbed);
    db.run("UPDATE skill_proposals SET status = 'applied', decided_at = ? WHERE id = ?", [nowIso(), proposalId]);
    system("info", `skill ${absorbed.id} merged into ${keeper.id} (verified with ${should.length + shouldNot.length} trigger evals)`);
    return { ok: true, reasons: [], meta: keeper.meta };
  };

  // ── the service ──────────────────────────────────────────────────────────────────────
  const getRec = (id: string): SkillRecord => {
    const rec = resolveRecord(id);
    if (!rec) throw new Error(`Unknown skill: ${id}`);
    return rec;
  };

  const service: TeamBotSkillService = {
    refresh,
    list: () => [...records.values()].map((r) => r.meta).sort((a, b) => a.id.localeCompare(b.id)),
    get: (id) => records.get(id)?.meta ?? records.get(toSkillId(id))?.meta,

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

    async load(skillId, runId) {
      const rec = getRec(skillId);
      if (!isActive(rec)) throw new Error(`Skill ${rec.id} is ${rec.meta.status} and cannot be loaded`);
      const prior = db.get<{ version: string }>("SELECT version FROM skill_loads WHERE run_id = ? AND skill_id = ?", [runId, rec.id]);
      let row = prior ? versionRow(rec.id, Number(prior.version)) : undefined;
      if (!row) {
        const shadow = rowWithStatus(rec.id, "shadow");
        const useShadow = shadow && !rec.meta.pinned && (Number.parseInt(sha256(`${runId}:${rec.id}`).slice(0, 8), 16) & 1) === 0;
        row = useShadow ? shadow : activeRow(rec.id);
        if (!row) throw new Error(`Skill ${rec.id} has no active version`);
        db.run("INSERT OR IGNORE INTO skill_loads (run_id, skill_id, version, at) VALUES (?, ?, ?, ?)", [runId, rec.id, String(row.version), nowIso()]);
        bus?.publish({ type: "run.skill.loaded", runId, data: { skillId: rec.id, version: String(row.version) } });
      }
      return { body: parseSkillMd(row.content).body, references: linkedFiles(rec.dir), version: String(row.version) };
    },

    assertRequiredLoaded(taskType, runId) {
      const required = [...records.values()].filter((r) => isActive(r) && r.meta.requiredForTaskTypes.includes(taskType)).map((r) => r.id);
      const loaded = new Set(db.all<{ skill_id: string }>("SELECT skill_id FROM skill_loads WHERE run_id = ?", [runId]).map((r) => r.skill_id));
      const missing = required.filter((id) => !loaded.has(id));
      return missing.length ? { ok: false, missing } : { ok: true };
    },

    feedback(f) {
      const input = SkillFeedback.omit({ id: true, at: true }).parse(f);
      const rec = resolveRecord(input.skillId);
      const full: SkillFeedback = { ...input, skillId: rec?.id ?? input.skillId, id: newId("skf"), at: nowIso() };
      db.run("INSERT INTO skill_feedback (id, skill_id, version, run_id, agent_id, verdict, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [full.id, full.skillId, full.version, full.runId, full.agentId, full.verdict, full.reason, full.at]);
      bus?.publish({ type: "skill.feedback", runId: full.runId, agentId: full.agentId, data: { skillId: full.skillId, verdict: full.verdict, reason: full.reason } });
      return full;
    },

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

    async install(source) {
      const staging = join(skillsHome, ".staging", newId("stg"));
      try {
        const fetched = await fetchSkill(source, staging, fetchFn);
        const content = readFileSync(join(staging, "SKILL.md"), "utf8");
        const { frontmatter } = parseSkillMd(content);
        const id = toSkillId(str(frontmatter.name));
        if (!id || !str(frontmatter.description)) throw new Error("SKILL.md needs a name and a description in its front matter");
        if (RESERVED_NAME.test(id)) throw new Error(`${id} is a reserved name on Windows`);
        const existing = records.get(id);
        if (existing && (existing.source.kind !== fetched.kind || existing.source.url !== fetched.url)) throw new Error(`A different skill named ${id} already exists`);
        if (existing?.meta.pinned) throw new Error(`Skill ${id} is pinned; unpin it before updating`);
        const scan = scanDir(staging, id, nowIso());
        storeScan(scan);
        if (scan.verdict === "block") return { scan };
        const trust: Trust = fetched.kind === "github" ? (fetched.repo && TRUSTED_REPOS.has(fetched.repo) ? "official" : "community") : "unverified";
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
        const rec: SkillRecord = existing ?? { id, dir: target, origin: "home", source: { kind: fetched.kind }, trust, contentHash: "", overrides: {}, createdAt: nowIso(), meta: undefined as unknown as SkillMeta };
        rec.dir = target;
        rec.origin = "home";
        rec.source = { kind: fetched.kind, url: fetched.url, pin: fetched.pin };
        rec.trust = trust;
        const quarantine = scan.verdict === "warn" && trust !== "official";
        if (quarantine) rec.overrides.status = "quarantine";
        else if (rec.overrides.status === "quarantine") delete rec.overrides.status;
        addVersion(id, content, "active", `install:${fetched.kind}`, fetched.pin);
        if (existing) dropPending(rec, "replaced by an updated install");
        rec.contentHash = sha256(content);
        rebuild(rec);
        system(quarantine ? "warn" : "info", `skill ${id} installed from ${fetched.url} (pin ${fetched.pin}, scan ${scan.verdict})`);
        return { meta: rec.meta, scan };
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    },

    async proposeVersion(skillId, newBody, rationale) {
      const rec = getRec(skillId);
      if (rec.meta.status === "archived" || rec.meta.status === "disabled") throw new Error(`Skill ${rec.id} is ${rec.meta.status}`);
      const active = activeRow(rec.id);
      if (!active) throw new Error(`Skill ${rec.id} has no active version`);
      if (Buffer.byteLength(newBody) > opts.maxSkillBytes) {
        system("info", `skill ${rec.id}: proposed version rejected (too large: ${Buffer.byteLength(newBody)} bytes)`);
        return rec.meta;
      }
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
      if (sha256(content) === active.content_hash || parseSkillMd(content).body.trim() === parseSkillMd(active.content).body.trim() && JSON.stringify(parseSkillMd(content).frontmatter) === JSON.stringify(parseSkillMd(active.content).frontmatter)) return rec.meta;
      const reject = (note: string) => {
        addVersion(rec.id, content, "rejected", "agent", rationale, note);
        system("info", `skill ${rec.id}: proposed version rejected (${note})`);
        return rec.meta;
      };
      if (Buffer.byteLength(content) > opts.maxSkillBytes) return reject(`too large (${Buffer.byteLength(content)} bytes)`);
      if (!parseSkillMd(content).body.trim()) return reject("empty body");
      const introduced = introducedFindings(scanBytes(Buffer.from(active.content), "SKILL.md"), scanBytes(Buffer.from(content), "SKILL.md"));
      const verdict = verdictOf(introduced);
      if (verdict === "block") return reject(`scan: ${introduced.filter((f) => f.severity === "critical").map((f) => f.ruleId).join(", ")}`);
      const before = await evalWith(rec, active.content);
      const after = await evalWith(rec, content);
      if (after.passed < before.passed) return reject(`trigger evals ${after.passed}/${after.total} < ${before.passed}/${before.total}`);
      if (rec.meta.pinned || verdict === "warn") {
        const note = rec.meta.pinned ? "pinned: waits for the user" : `scan: ${introduced.filter((f) => f.severity === "high").map((f) => f.ruleId).join(", ")}`;
        const row = addVersion(rec.id, content, "proposed", "agent", rationale, note);
        if (verdict === "warn") notifier?.notify({ title: msg.t("review.title"), body: msg.t("review.body", { skill: rec.id }), priority: "normal", reason: "needs-you" });
        system("info", `skill ${rec.id}: version ${row.version} proposed (${note})`);
        return rec.meta;
      }
      const old = rowWithStatus(rec.id, "shadow");
      if (old) setVersionStatus(rec.id, old.version, "replaced", "replaced by a newer proposal");
      const row = addVersion(rec.id, content, "shadow", "agent", rationale, `trigger evals ${after.passed}/${after.total}`);
      system("info", `skill ${rec.id}: version ${row.version} runs as shadow`);
      return rec.meta;
    },

    async curate() {
      const cutoff = new Date(now().getTime() - opts.proposalTtlDays * 86_400_000).toISOString();
      db.run("UPDATE skill_proposals SET status = 'expired', decided_at = ? WHERE status = 'pending' AND created_at < ?", [nowIso(), cutoff]);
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
          for (const r of active) {
            if (wordIn(routine.instruction, r.id) || wordIn(routine.name, r.id)) protectedIds.add(r.id);
            if (routine.taskType && r.meta.requiredForTaskTypes.includes(routine.taskType)) protectedIds.add(r.id);
          }
        }
        const limit = now().getTime() - opts.archiveAfterDays * 86_400_000;
        for (const r of active) {
          if (protectedIds.has(r.id)) continue;
          const last = db.get<{ at: string | null }>("SELECT MAX(at) AS at FROM skill_loads WHERE skill_id = ?", [r.id])?.at;
          if (Date.parse(r.createdAt) > limit || (last && Date.parse(last) > limit)) continue;
          r.overrides.status = "archived";
          rebuild(r);
          archived++;
          system("info", `skill ${r.id} archived: no use in ${opts.archiveAfterDays} days`);
        }
      }

      const candidates = [...records.values()].filter((r) => isActive(r) && !r.meta.pinned);
      const firstChunks = candidates.map((r) => ({ id: r.id, text: chunkText(embedText(r, activeContent(r)), opts.chunkChars)[0] ?? "" }));
      const vectors = new Map<string, number[]>();
      if (models) {
        try {
          for (const d of firstChunks) {
            const [v] = await router.vectors(d);
            if (v) vectors.set(d.id, v);
          }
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
          if (addProposal("merge", ids, ids.join("|"), `${ids[0]} and ${ids[1]} look like duplicates`, { similarity: Math.round(sim * 1000) / 1000, mode: va && vb ? "embedding" : "lexical", loads: { [a.id]: loadCount(a.id), [b.id]: loadCount(b.id) } })) proposals++;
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
        if (addProposal("improve", [r.id], `${r.id}@${v}`, badFeedback ? `${negative} of ${total} feedback reports on version ${v} are negative` : `${o.total - o.ok} of ${o.total} runs with version ${v} failed`, { feedback: Object.fromEntries(fb.map((x) => [x.verdict, x.n])), runs: o, reasons })) proposals++;
      }

      if (opts.autoMerge && models) {
        const pending = db.all<ProposalRow>("SELECT * FROM skill_proposals WHERE kind = 'merge' AND status = 'pending' ORDER BY created_at LIMIT ?", [opts.maxMergesPerRun]);
        for (const p of pending) if ((await applyMerge(p.id)).ok) merged++;
      }
      pruneEmbeddings();
      if (archived || proposals) {
        notifier?.notify({ title: msg.t("curate.title"), body: msg.t("curate.body", { archived, proposals }), priority: "low", reason: "summary" });
      }
      return { merged, archived, proposals };
    },

    recordOutcome,

    async readReference(skillId, relPath) {
      const rec = getRec(skillId);
      const rel = normalize(relPath).split(sep).join("/");
      if (!SUPPORT_DIRS.some((d) => rel.startsWith(`${d}/`))) throw new Error(`Only files under ${SUPPORT_DIRS.join(", ")} can be read`);
      const full = resolve(rec.dir, rel);
      const missing = () => new Error(`No such file in skill ${rec.id}: ${relPath}`);
      if (!full.startsWith(resolve(rec.dir) + sep) || !existsSync(full)) throw missing();
      // Resolve links too: a symlink inside references/ must not reach files outside the skill.
      const real = realpathSync(full);
      if (!real.startsWith(realpathSync(rec.dir) + sep) || !statSync(real).isFile()) throw missing();
      if (statSync(real).size > MAX_REFERENCE_BYTES) throw new Error(`${relPath} is too large to read`);
      const text = readFileSync(real, "utf8");
      return text.length > 200_000 ? `${text.slice(0, 200_000)}\n…` : text;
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

    loadsForRun: (runId) => db.all<{ skill_id: string; version: string; at: string }>("SELECT skill_id, version, at FROM skill_loads WHERE run_id = ? ORDER BY at", [runId]).map((r) => ({ skillId: r.skill_id, version: r.version, at: r.at })),

    versions(skillId) {
      const rec = getRec(skillId);
      return db.all<VersionRow>("SELECT * FROM skill_versions WHERE skill_id = ? ORDER BY version DESC", [rec.id]).map((r) => ({
        skillId: r.skill_id, version: String(r.version), status: r.status, author: r.author, rationale: r.rationale, contentHash: r.content_hash,
        createdAt: r.created_at, ...(r.decided_at ? { decidedAt: r.decided_at } : {}), ...(r.note ? { note: r.note } : {}),
      }));
    },

    diff(skillId, fromVersion, toVersion) {
      const rec = getRec(skillId);
      const a = versionRow(rec.id, Number(fromVersion));
      const b = versionRow(rec.id, Number(toVersion));
      if (!a || !b) throw new Error(`Unknown version of ${rec.id}`);
      return unifiedDiff(a.content, b.content, `${rec.id}@${fromVersion}`, `${rec.id}@${toVersion}`);
    },

    restore(skillId, version) {
      const rec = getRec(skillId);
      const old = versionRow(rec.id, Number(version));
      if (!old) throw new Error(`Unknown version ${version} of ${rec.id}`);
      addVersion(rec.id, old.content, "active", "user", `restored version ${version}`);
      dropPending(rec, `user restored version ${version}`);
      writeToDisk(rec, old.content);
      rebuild(rec);
      return rec.meta;
    },

    promote(skillId, version) {
      const rec = getRec(skillId);
      const row = versionRow(rec.id, Number(version));
      if (!row || !["proposed", "shadow"].includes(row.status)) throw new Error(`Version ${version} of ${rec.id} is not a proposal`);
      activate(rec, row, "promoted by the user");
      dropPending(rec, `user promoted version ${version}`);
      save(rec);
      return rec.meta;
    },

    update(skillId, patch) {
      const rec = getRec(skillId);
      // Field by field: zod 4 applies .default() inside .partial(), which would reset fields the patch leaves out.
      const valid: MetaPatch = {};
      if (patch.pinned !== undefined) valid.pinned = SkillMeta.shape.pinned.parse(patch.pinned);
      if (patch.status !== undefined) valid.status = SkillMeta.shape.status.parse(patch.status);
      if (patch.requiredForTaskTypes !== undefined) valid.requiredForTaskTypes = SkillMeta.shape.requiredForTaskTypes.parse(patch.requiredForTaskTypes);
      if (patch.requiresTools !== undefined) valid.requiresTools = SkillMeta.shape.requiresTools.parse(patch.requiresTools);
      rec.overrides = { ...rec.overrides, ...valid };
      if (valid.status && valid.status !== "archived") delete rec.supersededBy;
      rebuild(rec);
      return rec.meta;
    },

    async create(input: CreateSkillInput, actor: string) {
      const id = toSkillId(input.name);
      if (!id) throw new Error("A skill needs a name");
      if (RESERVED_NAME.test(id)) throw new Error(`${id} is a reserved name on Windows`);
      if (!input.description.trim()) throw new Error("A skill needs a description");
      if (records.has(id)) throw new Error(`Skill ${id} already exists; use proposeVersion to change it`);
      const fm = withTeambotFields({ name: id, description: input.description.trim() }, {
        requiredForTaskTypes: input.requiredForTaskTypes ?? [],
        requiresTools: input.requiresTools ?? [],
        triggers: { should: input.triggers?.should ?? [], shouldNot: input.triggers?.shouldNot ?? [] },
      });
      const content = composeSkillMd(fm, input.body);
      const scan = report(id, scanBytes(Buffer.from(content), "SKILL.md"), nowIso());
      storeScan(scan);
      if (scan.verdict === "block") return { scan };
      if (Buffer.byteLength(content) > opts.maxSkillBytes) throw new Error("Skill is too large");
      const dir = homeDirFor(id);
      if (existsSync(join(dir, "SKILL.md"))) throw new Error(`Skill ${id} already exists on disk; refresh to pick it up`);
      mkdirSync(dir, { recursive: true });
      writeAtomic(join(dir, "SKILL.md"), content);
      const rec: SkillRecord = { id, dir, origin: "home", source: { kind: "agent-created" }, trust: "own-result", contentHash: sha256(content), overrides: scan.verdict === "warn" ? { status: "quarantine" } : {}, createdAt: nowIso(), meta: undefined as unknown as SkillMeta };
      addVersion(id, content, "active", actor, "created");
      rebuild(rec);
      return { meta: rec.meta, scan };
    },

    scan(skillId) {
      const rec = getRec(skillId);
      const rep: ScanReport = scanDir(rec.dir, rec.id, nowIso());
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
      db.run("UPDATE skill_proposals SET status = 'dismissed', decided_at = ? WHERE id = ? AND status = 'pending'", [nowIso(), id]);
    },
    close() {
      unsubscribe?.();
    },
  };

  refresh();
  return service;
}

