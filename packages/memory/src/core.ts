/*
 * editCore() is ported from Hermes Agent tools/memory_tool_store.py (MIT License, Copyright (c) 2025 Nous Research):
 * an atomic add/patch/remove batch checked against the final char budget of a bounded memory file.
 */
import { existsSync, readdirSync } from "node:fs";
import {
  Entity,
  MemoryItem,
  newId,
  type AgentRegistry,
  type EventBus,
  type MemoryJournalEntry,
  type MemoryKind,
  type MemoryScope,
  type ModelGateway,
} from "@teambot/contracts";
import { paths, type Db } from "@teambot/store";
import type { z } from "zod";
import { acceptCoreEntry } from "./acceptance.ts";
import { MemoryError } from "./errors.ts";
import {
  absPath,
  charCount,
  fileFor,
  fileStamp,
  parseEntries,
  readFileChecked,
  renderEntries,
  scopeForFile,
  writeFileAtomic,
} from "./markdown.ts";
import { closestEntries, findUniqueMatch, spanOccurrences } from "./match.ts";
import { createPrompts, type Prompts } from "./prompts.ts";
import { Repo, type Placement, type StoredItem } from "./repo.ts";
import { canonical, contentHash, normalizeText, sha256, slug, words } from "./text.ts";
import { scanThreats } from "./threats.ts";
import { initVectorBackend, type VectorMode } from "./vectors.ts";

export interface MemoryLimits {
  /** Max chars of one core MEMORY.md (Hermes default 2,200). */
  coreChars: number;
  /** Max chars of USER.md (Hermes default 1,375). */
  profileChars: number;
  /** Cosine similarity below which a semantic match is ignored. Depends on the embedding model. */
  semanticMinScore: number;
  /** Cosine similarity at or above which a captured fact counts as a duplicate. */
  duplicateSimilarity: number;
  /** Cosine similarity at or above which an existing fact is checked for contradiction. */
  relatedSimilarity: number;
  /** Default token budget of contextFor (snapshot + recall). */
  contextTokens: number;
  /** The snapshot stays frozen while an agent keeps getting turns closer together than this (prompt cache). */
  snapshotIdleMs: number;
  /** Recall count before dream() promotes a fact into core memory. */
  promoteMinUses: number;
  /** Unused, unpinned facts/episodes/knowledge older than this fade (validUntil set) during dream(). */
  fadeAfterDays: number;
  /** Max model calls per dream() run. */
  dreamModelCalls: number;
  recencyHalfLifeDays: number;
  /** An embed() call that takes longer counts as failed (keyword-only search until the retry window passes). */
  embedTimeoutMs: number;
}

export const DEFAULT_LIMITS: MemoryLimits = {
  coreChars: 2200,
  profileChars: 1375,
  semanticMinScore: 0.35,
  duplicateSimilarity: 0.92,
  relatedSimilarity: 0.6,
  contextTokens: 2500,
  snapshotIdleMs: 5 * 60_000,
  promoteMinUses: 3,
  fadeAfterDays: 180,
  dreamModelCalls: 20,
  recencyHalfLifeDays: 60,
  embedTimeoutMs: 10_000,
};

const EMBED_RETRY_MS = 60_000;

export interface MemoryDeps {
  /** Shared SQLite database (@teambot/store). The package registers its own "memory" migrations. */
  db: Db;
  /** Embeddings (semantic search, dedupe) and the cheap/local model (capture, contradiction check, dream). */
  models?: ModelGateway;
  /** Receives a "memory.written" event per journal entry. */
  events?: EventBus;
  /** Resolves an agent's team when search() is called with only an agentId. */
  agents?: Pick<AgentRegistry, "get">;
  /** Markdown source of truth; default TEAMBOT_HOME/memory. */
  memoryDir?: string;
  /** Prompt files; default <repo>/prompts/memory. */
  promptsDir?: string;
  /** "auto" loads sqlite-vec when installed, "js" forces brute-force cosine in JS. */
  vector?: VectorMode;
  limits?: Partial<MemoryLimits>;
  now?: () => Date;
  log?: (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;
}

/** A memory item as callers hand it in: schema defaults (confidence, tags, ...) may be left out. */
export type ItemDraft = Omit<z.input<typeof MemoryItem>, "id" | "createdAt" | "updatedAt"> & { id?: string };

export type JournalOp = MemoryJournalEntry["op"];

export interface WriteOptions {
  batch?: string;
  op?: JournalOp;
  /** Skip the core acceptance check (hand edits and undo only). */
  bypassAcceptance?: boolean;
}

export type CoreTarget = { kind: "profile" } | { kind: "core"; scope: MemoryScope };

export interface CoreOp {
  action: "add" | "patch" | "remove";
  content?: string;
  old_text?: string;
}

export interface EntityInput {
  id?: string;
  type?: Entity["type"];
  name: string;
  attributes?: Record<string, string>;
  relations?: { type: string; targetId: string }[];
}

export const isCoreKind = (k: MemoryKind): k is "profile" | "core" => k === "profile" || k === "core";

/** Writes by the user (dashboard, hand edits) may store text again that was forgotten; agents and capture may not. */
const isUserActor = (actor: string): boolean => actor === "user" || actor.startsWith("user:");

function withDeadline<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

interface CachedEntity {
  id: string;
  norm: string;
  name: string;
  relations: { type: string; targetId: string }[];
}

/** State, persistence, Markdown mirror, journal, entities and embeddings. Search/capture/dream build on this. */
export class MemoryCore {
  readonly repo: Repo;
  readonly db: Db;
  readonly models: ModelGateway | undefined;
  readonly events: EventBus | undefined;
  readonly agents: Pick<AgentRegistry, "get"> | undefined;
  readonly memoryDir: string;
  readonly prompts: Prompts;
  readonly limits: MemoryLimits;
  readonly vectorBackend: "sqlite-vec" | "js";
  readonly clock: () => Date;
  readonly log: NonNullable<MemoryDeps["log"]>;

  private stamps = new Map<string, string | undefined>();
  private pendingEvents: { itemId: string; op: string; kind: string }[] = [];
  private entityCache: CachedEntity[] | undefined;
  private embedRunning: Promise<void> | undefined;
  private embedFailedAt = 0;
  private embedDown = false;
  private embedModel: string | undefined;
  private queryCache = new Map<string, number[]>();

  constructor(deps: MemoryDeps) {
    this.db = deps.db;
    this.repo = new Repo(deps.db);
    this.models = deps.models;
    this.events = deps.events;
    this.agents = deps.agents;
    this.memoryDir = deps.memoryDir ?? paths.memory();
    this.prompts = createPrompts(deps.promptsDir);
    this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
    this.vectorBackend = initVectorBackend(deps.db, deps.vector ?? "auto");
    this.clock = deps.now ?? (() => new Date());
    this.log = deps.log ?? ((level, message, data) => (level === "info" ? undefined : console.warn(`[memory] ${message}`, data ?? "")));
  }

  iso(): string {
    return this.clock().toISOString();
  }

  // ── journal + events ───────────────────────────────────────────────────────────────────

  record(op: JournalOp, itemId: string, before: MemoryItem | undefined, after: MemoryItem | undefined, actor: string, batch?: string): MemoryJournalEntry {
    const entry: MemoryJournalEntry = { id: newId("mjn"), op, itemId, actor, at: this.iso(), undone: false };
    if (before) entry.before = before;
    if (after) entry.after = after;
    this.repo.addJournal(entry, batch);
    this.pendingEvents.push({ itemId, op, kind: (after ?? before)?.kind ?? "unknown" });
    return entry;
  }

  /** Runs fn in a transaction, then publishes the journal events and schedules embeddings. */
  mutate<T>(fn: () => T): T {
    let out: T;
    try {
      out = this.db.tx(fn);
    } catch (err) {
      this.pendingEvents = [];
      throw err;
    }
    const events = this.pendingEvents;
    this.pendingEvents = [];
    for (const data of events) this.events?.publish({ type: "memory.written", data });
    this.scheduleEmbeddings();
    return out;
  }

  // ── writes ─────────────────────────────────────────────────────────────────────────────

  build(draft: ItemDraft, existing: MemoryItem | undefined): MemoryItem {
    const at = this.iso();
    let item: MemoryItem;
    try {
      item = MemoryItem.parse({
        ...draft,
        content: (draft.content ?? "").trim(),
        id: draft.id ?? existing?.id ?? newId("mem"),
        createdAt: existing?.createdAt ?? at,
        updatedAt: at,
      });
    } catch (err) {
      throw new MemoryError("invalid", "Invalid memory item.", { error: String(err) });
    }
    if (!item.content) throw new MemoryError("empty", "Memory content is empty.");
    if (item.kind === "profile") item = { ...item, scope: { level: "global" } };
    return this.linkEntities(item);
  }

  write(draft: ItemDraft, actor: string, opts: WriteOptions = {}): MemoryItem {
    const existing = draft.id ? this.repo.byId(draft.id) : undefined;
    const content = (draft.content ?? "").trim();
    if (!existing || existing.item.content !== content) this.rejectForgotten(content, draft.source?.kind, actor);
    const item = this.build(draft, existing?.item);
    if (isCoreKind(item.kind) || (existing && isCoreKind(existing.item.kind))) return this.writeCore(item, actor, opts);
    if (item.kind === "lesson" && !opts.bypassAcceptance) this.rejectThreats(item.content);
    const untrusted = item.kind !== "lesson" && scanThreats(item.content, "all").length > 0;
    return this.mutate(() => {
      const names = this.entityNames(item.entityIds);
      const stored = existing ? this.repo.replace(item, { untrusted, file: undefined, position: undefined }, names) : this.repo.insert(item, { untrusted }, names);
      this.record(existing ? (opts.op ?? "update") : "create", item.id, existing?.item, stored.item, actor, opts.batch);
      return stored.item;
    });
  }

  /** Forgotten content stays forgotten: only the user can store the same text again. */
  rejectForgotten(content: string, sourceKind: string | undefined, actor: string): void {
    if (sourceKind === "user" || isUserActor(actor)) return;
    if (this.repo.isForgotten(contentHash(content))) throw new MemoryError("forgotten", "This content was forgotten on request and is not stored again.");
  }

  private rejectThreats(content: string): void {
    const threats = scanThreats(content, "strict");
    if (threats.length > 0) throw new MemoryError("threat", `Content matches threat pattern(s): ${threats.join(", ")}.`, { patterns: threats });
  }

  /** Acceptance + budget check for an entry going into a bounded Markdown file. */
  checkCore(item: MemoryItem, file: string, excludeIds: string[], opts: WriteOptions): { duplicate?: StoredItem } {
    if (!opts.bypassAcceptance) {
      const acc = acceptCoreEntry(item.content);
      if (!acc.ok) throw new MemoryError(acc.code, acc.reason, acc.match ? { match: acc.match } : {});
    }
    const current = this.repo.listFile(file);
    const others = current.filter((s) => !excludeIds.includes(s.item.id));
    const duplicate = others.find((s) => normalizeText(s.item.content) === normalizeText(item.content));
    if (duplicate) return { duplicate };
    const limit = this.limitFor(item.kind);
    const before = charCount(current.map((s) => s.item.content));
    const after = charCount([...others.map((s) => s.item.content), item.content]);
    if (after > limit && after > before) {
      throw new MemoryError("over-budget", `Memory at ${before}/${limit} chars; this entry would exceed the limit by ${after - limit} chars.`, {
        usage: `${before}/${limit}`,
        limit,
        needed: after - limit,
        currentEntries: others.map((s) => s.item.content),
      });
    }
    return {};
  }

  limitFor(kind: MemoryKind): number {
    return kind === "profile" ? this.limits.profileChars : this.limits.coreChars;
  }

  placeFor(item: MemoryItem, existing?: StoredItem): Placement {
    if (!isCoreKind(item.kind) || item.validUntil || item.supersededBy) {
      const file = existing?.file;
      return isCoreKind(item.kind) && file ? { file, position: existing?.position } : { file: undefined, position: undefined };
    }
    const file = fileFor(item.kind, item.scope);
    return { file, position: existing?.file === file && existing.position !== undefined ? existing.position : this.repo.maxPosition(file) + 1 };
  }

  private writeCore(item: MemoryItem, actor: string, opts: WriteOptions): MemoryItem {
    const prior = this.repo.byId(item.id);
    const newFile = isCoreKind(item.kind) ? fileFor(item.kind, item.scope) : undefined;
    const files = new Set([prior?.file, newFile].filter((f): f is string => !!f));
    for (const f of files) this.syncFile(f);
    const existing = this.repo.byId(item.id);
    if (newFile) {
      const { duplicate } = this.checkCore(item, newFile, [item.id], opts);
      if (duplicate && !existing) return duplicate.item;
      if (duplicate && existing && !isCoreKind(existing.item.kind)) {
        throw new MemoryError("conflict", "Core memory already holds this entry.", { duplicateId: duplicate.item.id });
      }
    }
    const stored = this.mutate(() => {
      const names = this.entityNames(item.entityIds);
      const place = this.placeFor(item, existing);
      const s = existing ? this.repo.replace(item, place, names) : this.repo.insert(item, place, names);
      this.record(existing ? (opts.op ?? "update") : "create", item.id, existing?.item, s.item, actor, opts.batch);
      return s;
    });
    for (const f of files) this.renderFile(f);
    return stored.item;
  }

  supersede(oldId: string, next: ItemDraft, actor: string, opts: WriteOptions = {}): MemoryItem {
    const old = this.repo.byId(oldId);
    if (!old) throw new MemoryError("not-found", `Memory item ${oldId} not found.`);
    if (old.file) this.syncFile(old.file);
    const cur = this.repo.byId(oldId);
    if (!cur) throw new MemoryError("not-found", `Memory item ${oldId} was removed from its file.`);
    if (cur.item.supersededBy) throw new MemoryError("conflict", `Memory item ${oldId} is already superseded by ${cur.item.supersededBy}.`);
    const at = this.iso();
    const { id: _ignored, ...rest } = next;
    this.rejectForgotten((next.content ?? "").trim(), next.source?.kind, actor);
    const item = this.build({ ...rest, validFrom: next.validFrom ?? at }, undefined);
    const newFile = isCoreKind(item.kind) ? fileFor(item.kind, item.scope) : undefined;
    if (newFile) this.syncFile(newFile);
    if (newFile) this.checkCore(item, newFile, [oldId], opts);
    if (item.kind === "lesson" && !opts.bypassAcceptance) this.rejectThreats(item.content);
    const untrusted = !isCoreKind(item.kind) && item.kind !== "lesson" && scanThreats(item.content, "all").length > 0;
    const created = this.mutate(() => {
      const oldAfter: MemoryItem = { ...cur.item, validUntil: at, supersededBy: item.id, updatedAt: at };
      this.repo.replace(oldAfter, {}, this.entityNames(oldAfter.entityIds));
      const place: Placement = newFile
        ? { file: newFile, position: cur.file === newFile && cur.position !== undefined ? cur.position : this.repo.maxPosition(newFile) + 1, untrusted }
        : { untrusted };
      const s = this.repo.insert(item, place, this.entityNames(item.entityIds));
      this.record("supersede", oldId, cur.item, oldAfter, actor, opts.batch);
      this.record("create", item.id, undefined, s.item, actor, opts.batch);
      return s.item;
    });
    for (const f of new Set([cur.file, newFile])) if (f) this.renderFile(f);
    return created;
  }

  /**
   * Real delete: row, FTS, vector, entity links, Markdown entry and journal snapshots, plus the duplicates dream()
   * merged into this item (hidden copies of the same fact). Not undoable.
   */
  forget(id: string, actor: string): void {
    const found = this.repo.byId(id);
    if (!found) throw new MemoryError("not-found", `Memory item ${id} not found.`);
    if (found.file) this.syncFile(found.file);
    // A hand edit may have changed or removed the entry meanwhile; the journal still holds the earlier text.
    const cur = this.repo.byId(id);
    const targets = [{ id, kind: found.item.kind, contents: [found.item.content, ...(cur ? [cur.item.content] : [])] }];
    for (const m of this.repo.mergedInto(id)) targets.push({ id: m.item.id, kind: m.item.kind, contents: [m.item.content] });
    const prev = this.db.get<{ secure_delete: number }>("PRAGMA secure_delete")?.secure_delete ?? 0;
    this.db.exec("PRAGMA secure_delete = ON");
    try {
      this.mutate(() => {
        for (const t of targets) {
          for (const h of new Set(t.contents.map(contentHash))) this.repo.addForgotten(h, this.iso());
          this.repo.remove(t.id);
          this.repo.scrubJournal(t.id);
          this.record("forget", t.id, undefined, undefined, actor);
          this.pendingEvents[this.pendingEvents.length - 1] = { itemId: t.id, op: "forget", kind: t.kind };
        }
      });
      this.db.exec("INSERT INTO memory_fts(memory_fts) VALUES('optimize')");
    } finally {
      this.db.exec(`PRAGMA secure_delete = ${prev ? "ON" : "OFF"}`);
    }
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // A busy checkpoint only delays removal from the WAL file; the rows are already gone.
    }
    if (cur?.file) this.renderFile(cur.file);
  }

  // ── undo ───────────────────────────────────────────────────────────────────────────────

  undo(journalId: string, actor: string): void {
    const e = this.repo.journalEntry(journalId);
    if (!e) throw new MemoryError("not-found", `Journal entry ${journalId} not found.`);
    if (e.undone) throw new MemoryError("conflict", "This change was already undone.");
    if (e.op === "forget") throw new MemoryError("cannot-undo", "Forgotten memory is deleted for real and cannot be restored.");
    if (e.op === "create") {
      // Undoing the creation of a superseding item undoes the supersede, so the old item comes back too.
      const prior = this.repo.precedingEntry(e.id);
      if (prior?.op === "supersede" && !prior.undone && prior.after?.supersededBy === e.itemId) {
        const succ = this.repo.byId(e.itemId);
        if (succ?.file) this.syncFile(succ.file);
        const now = this.repo.byId(e.itemId);
        if (now && (!e.after || canonical(now.item) !== canonical(e.after))) {
          throw new MemoryError("conflict", "The memory item changed after this journal entry; undo the later change first.");
        }
        this.undo(prior.id, actor);
        this.repo.markUndone(e.id);
        return;
      }
    }
    const files = new Set<string>();
    const touch = (s?: StoredItem, item?: MemoryItem) => {
      if (s?.file) files.add(s.file);
      if (item && isCoreKind(item.kind)) files.add(fileFor(item.kind, item.scope));
    };
    touch(this.repo.byId(e.itemId), e.before);
    touch(undefined, e.after);
    for (const f of files) this.syncFile(f);
    const same = (a: MemoryItem, b: MemoryItem | undefined) => !!b && canonical(a) === canonical(b);
    const changedSince = () => new MemoryError("conflict", "The memory item changed after this journal entry; undo the later change first.");
    const at = this.iso();
    this.mutate(() => {
      const cur = this.repo.byId(e.itemId);
      switch (e.op) {
        case "create": {
          if (cur) {
            if (!same(cur.item, e.after)) throw changedSince();
            touch(cur);
            this.repo.remove(cur.item.id);
            this.record("delete", cur.item.id, cur.item, undefined, actor);
          }
          break;
        }
        case "update":
        case "promote":
        case "merge":
        case "supersede": {
          if (!cur || !e.before) throw changedSince();
          if (!same(cur.item, e.after)) throw changedSince();
          const restored: MemoryItem = { ...e.before, updatedAt: at };
          const s = this.repo.replace(restored, this.placeFor(restored, cur), this.entityNames(restored.entityIds));
          touch(cur, restored);
          this.record("update", restored.id, cur.item, s.item, actor);
          const successor = e.op === "supersede" ? e.after?.supersededBy : undefined;
          const created = successor ? this.repo.followingEntry(e.id, successor) : undefined;
          const succ = successor && created?.op === "create" ? this.repo.byId(successor) : undefined;
          if (succ) {
            touch(succ);
            this.repo.remove(succ.item.id);
            this.record("delete", succ.item.id, succ.item, undefined, actor);
          }
          break;
        }
        case "delete": {
          if (!e.before) throw new MemoryError("cannot-undo", "Nothing to restore.");
          if (cur) throw changedSince();
          const restored: MemoryItem = { ...e.before, updatedAt: at };
          const s = this.repo.insert(restored, this.placeFor(restored), this.entityNames(restored.entityIds));
          touch(s, restored);
          this.record("create", restored.id, undefined, s.item, actor);
          break;
        }
      }
      this.repo.markUndone(journalId);
    });
    for (const f of files) this.renderFile(f);
  }

  undoBatch(batch: string, actor: string): { undone: number; failed: { id: string; error: string }[] } {
    let undone = 0;
    const failed: { id: string; error: string }[] = [];
    for (const e of this.repo.journalBatch(batch)) {
      if (e.op === "forget" || this.repo.journalEntry(e.id)?.undone) continue;
      try {
        this.undo(e.id, actor);
        undone++;
      } catch (err) {
        failed.push({ id: e.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { undone, failed };
  }

  // ── Markdown mirror ────────────────────────────────────────────────────────────────────

  /** Pulls hand edits of one Markdown file into SQLite (the file wins). Returns the number of changes. */
  syncFile(rel: string): number {
    const abs = absPath(this.memoryDir, rel);
    const stamp = fileStamp(abs);
    if (stamp !== undefined && this.stamps.get(rel) === stamp) return 0;
    const read = readFileChecked(abs);
    if (!read.ok) {
      this.log("warn", `cannot read ${rel}; keeping the SQLite mirror unchanged`);
      return 0;
    }
    const known = this.repo.fileHash(rel);
    const hash = sha256(read.raw);
    if (!read.exists && known === undefined) {
      if (this.repo.listFile(rel).length > 0) this.renderFile(rel);
      return 0;
    }
    if (known === hash) {
      this.stamps.set(rel, stamp);
      return 0;
    }
    const { kind, scope } = scopeForFile(rel);
    const entries = parseEntries(read.raw);
    const active = this.repo.listFile(rel);
    const at = this.iso();
    let changes = 0;
    let needsRender = false;
    this.mutate(() => {
      const seen = new Set<string>();
      entries.forEach((entry, idx) => {
        const position = idx + 1;
        const cur = entry.id && !seen.has(entry.id) ? this.repo.byId(entry.id) : undefined;
        if (cur) {
          seen.add(cur.item.id);
          const sameScope = canonical(cur.item.scope) === canonical(scope);
          if (cur.item.content !== entry.content || cur.item.validUntil || cur.item.supersededBy || cur.item.kind !== kind || !sameScope || cur.file !== rel) {
            const { validUntil: _v, supersededBy: _s, ...base } = cur.item;
            const next = this.linkEntities({ ...base, kind, scope, content: entry.content, updatedAt: at });
            const s = this.repo.replace(next, { file: rel, position }, this.entityNames(next.entityIds));
            this.record("update", next.id, cur.item, s.item, "user:file");
            changes++;
          } else if (cur.position !== position) this.repo.setPosition(cur.item.id, position);
          return;
        }
        const item = this.build({ kind, scope, content: entry.content, source: { kind: "user", ref: `file:${rel}`, at }, confidence: 0.95 }, undefined);
        const s = this.repo.insert(item, { file: rel, position }, this.entityNames(item.entityIds));
        seen.add(item.id);
        this.record("create", item.id, undefined, s.item, "user:file");
        changes++;
        needsRender = true;
      });
      for (const s of active) {
        if (seen.has(s.item.id)) continue;
        this.repo.remove(s.item.id);
        this.record("delete", s.item.id, s.item, undefined, "user:file");
        changes++;
      }
    });
    if (needsRender) this.renderFile(rel);
    else {
      this.repo.setFileHash(rel, hash, at);
      this.stamps.set(rel, stamp);
    }
    if (changes > 0) this.log("info", `synced ${changes} hand edit(s) from ${rel}`);
    return changes;
  }

  /** Writes the active entries of a file from SQLite to Markdown (atomic). */
  renderFile(rel: string): void {
    const abs = absPath(this.memoryDir, rel);
    const entries = this.repo.listFile(rel).map((s) => ({ id: s.item.id, content: s.item.content }));
    const text = renderEntries(entries);
    if (entries.length === 0 && !existsSync(abs)) {
      this.repo.setFileHash(rel, sha256(""), this.iso());
      this.stamps.set(rel, undefined);
      return;
    }
    writeFileAtomic(abs, text);
    this.repo.setFileHash(rel, sha256(text), this.iso());
    this.stamps.set(rel, fileStamp(abs));
  }

  knownFiles(): string[] {
    const rels = new Set<string>(["USER.md", "MEMORY.md", ...this.repo.files()]);
    for (const sub of ["agents", "teams"]) {
      const dir = absPath(this.memoryDir, sub);
      if (!existsSync(dir)) continue;
      for (const d of readdirSync(dir, { withFileTypes: true })) {
        if (d.isDirectory() && /^[A-Za-z0-9_-]{1,80}$/.test(d.name) && existsSync(absPath(this.memoryDir, `${sub}/${d.name}/MEMORY.md`))) rels.add(`${sub}/${d.name}/MEMORY.md`);
      }
    }
    return [...rels];
  }

  syncAll(): number {
    let n = 0;
    for (const rel of this.knownFiles()) n += this.syncFile(rel);
    return n;
  }

  /** Hermes-style batch edit of one bounded file: all-or-nothing, checked against the final char budget. */
  editCore(target: CoreTarget, ops: CoreOp[], actor: string): { usage: string; entryCount: number; changed: number } {
    if (ops.length === 0) throw new MemoryError("invalid", "operations list is empty.");
    const kind = target.kind;
    const scope: MemoryScope = target.kind === "profile" ? { level: "global" } : target.scope;
    const file = fileFor(kind, scope);
    this.syncFile(file);
    const current = this.repo.listFile(file);
    const working: { content: string; orig?: StoredItem }[] = current.map((s) => ({ content: s.item.content, orig: s }));
    ops.forEach((op, i) => {
      const pos = `Operation ${i + 1} (${op.action})`;
      const accept = (text: string) => {
        const acc = acceptCoreEntry(text);
        if (!acc.ok) throw new MemoryError(acc.code, `${pos}: ${acc.reason}`, acc.match ? { match: acc.match } : {});
        if (!isUserActor(actor) && this.repo.isForgotten(contentHash(text))) {
          throw new MemoryError("forgotten", `${pos}: this content was forgotten on request and is not stored again.`);
        }
      };
      if (op.action === "add") {
        const content = (op.content ?? "").trim();
        if (!content) throw new MemoryError("invalid", `${pos}: content is required.`);
        accept(content);
        if (!working.some((w) => normalizeText(w.content) === normalizeText(content))) working.push({ content });
        return;
      }
      const oldText = op.action === "patch" ? (op.old_text ?? "") : (op.old_text ?? "").trim();
      if (!oldText.trim()) throw new MemoryError("invalid", `${pos}: old_text is required.`);
      const contents = working.map((w) => w.content);
      const m = findUniqueMatch(contents, oldText);
      if (m.ambiguous) throw new MemoryError("ambiguous", `${pos}: '${oldText}' matched several different entries; be more specific.`);
      if (m.index === undefined) {
        throw new MemoryError("no-match", `${pos}: no entry matched '${oldText}'.`, { closestEntries: closestEntries(contents, oldText) });
      }
      if (op.action === "remove") {
        working.splice(m.index, 1);
        return;
      }
      const entry = working[m.index]!;
      const replacement = op.content ?? "";
      if (!replacement.trim()) throw new MemoryError("invalid", `${pos}: content (the new text for old_text) is required.`);
      if (spanOccurrences(entry.content, oldText) > 1) throw new MemoryError("ambiguous", `${pos}: '${oldText}' occurs more than once in the entry.`);
      const patched = entry.content.replace(oldText, () => replacement).trim();
      if (patched === entry.content) throw new MemoryError("invalid", `${pos}: patch leaves the entry unchanged.`);
      accept(patched);
      working[m.index] = { ...entry, content: patched };
    });
    if (current.length > 0 && working.length === 0 && !(ops.length === 1 && ops[0]!.action === "remove")) {
      throw new MemoryError("would-empty", "This batch would remove every entry; remove the last entry on its own if that is intended.");
    }
    const limit = this.limitFor(kind);
    const before = charCount(current.map((s) => s.item.content));
    const total = charCount(working.map((w) => w.content));
    if (total > limit && total > before) {
      throw new MemoryError("over-budget", `Applying all operations would put memory at ${total}/${limit} chars: free at least ${total - limit} chars in the same batch.`, {
        usage: `${before}/${limit}`,
        limit,
        needed: total - limit,
        currentEntries: current.map((s) => s.item.content),
      });
    }
    const at = this.iso();
    let changed = 0;
    this.mutate(() => {
      const kept = new Set(working.flatMap((w) => (w.orig ? [w.orig.item.id] : [])));
      for (const s of current) {
        if (kept.has(s.item.id)) continue;
        this.repo.remove(s.item.id);
        this.record("delete", s.item.id, s.item, undefined, actor);
        changed++;
      }
      working.forEach((w, idx) => {
        const position = idx + 1;
        if (w.orig) {
          if (w.orig.item.content !== w.content) {
            const next = this.linkEntities({ ...w.orig.item, content: w.content, updatedAt: at });
            const s = this.repo.replace(next, { file, position }, this.entityNames(next.entityIds));
            this.record("update", next.id, w.orig.item, s.item, actor);
            changed++;
          } else if (w.orig.position !== position) this.repo.setPosition(w.orig.item.id, position);
          return;
        }
        const item = this.build({ kind, scope, content: w.content, source: { kind: "agent", ref: actor, at }, confidence: 0.8 }, undefined);
        const s = this.repo.insert(item, { file, position }, this.entityNames(item.entityIds));
        this.record("create", item.id, undefined, s.item, actor);
        changed++;
      });
    });
    this.renderFile(file);
    return { usage: `${total}/${limit}`, entryCount: working.length, changed };
  }

  // ── entities ───────────────────────────────────────────────────────────────────────────

  private cachedEntities(): CachedEntity[] {
    this.entityCache ??= this.repo.entities().map((e) => ({ id: e.id, name: e.name, norm: words(e.name).join(" "), relations: e.relations }));
    return this.entityCache;
  }

  entities(): Entity[] {
    return this.repo.entities();
  }

  upsertEntity(input: EntityInput): Entity {
    const id = input.id ?? `ent_${slug(input.name)}`;
    const cur = this.repo.entity(id);
    const relations = [...(cur?.relations ?? []), ...(input.relations ?? [])].filter(
      (r, i, all) => all.findIndex((x) => x.type === r.type && x.targetId === r.targetId) === i,
    );
    const e = Entity.parse({
      id,
      type: input.type ?? cur?.type ?? "other",
      name: input.name || cur?.name || id,
      attributes: { ...(cur?.attributes ?? {}), ...(input.attributes ?? {}) },
      relations,
    });
    const norm = words(e.name).join(" ");
    this.db.tx(() => {
      this.repo.putEntity(e, norm, this.iso());
      if (norm.length >= 3) for (const rid of this.repo.ridsMatching(`"${norm}"`)) this.repo.linkEntity(rid, id);
    });
    this.entityCache = undefined;
    return e;
  }

  /** Resolves entity ids (or names) to existing entities, auto-links entities named in the text. */
  linkEntities(item: MemoryItem): MemoryItem {
    const ids = new Set<string>();
    for (const ref of item.entityIds) {
      if (this.repo.entity(ref)) ids.add(ref);
      else ids.add(this.upsertEntity(ref.startsWith("ent_") ? { id: ref, name: ref.slice(4).replace(/-/g, " ") } : { name: ref }).id);
    }
    if (item.kind === "entity") {
      const name = (item.title ?? item.content.split("\n")[0] ?? "").slice(0, 80).trim();
      if (name) ids.add(this.upsertEntity({ name }).id);
    }
    const text = ` ${words(`${item.title ?? ""} ${item.content}`).join(" ")} `;
    for (const e of this.cachedEntities()) if (e.norm.length >= 3 && text.includes(` ${e.norm} `)) ids.add(e.id);
    const entityIds = [...ids];
    return entityIds.length === item.entityIds.length && entityIds.every((x, i) => x === item.entityIds[i]) ? item : { ...item, entityIds };
  }

  entityNames(ids: string[]): string[] {
    const cache = this.cachedEntities();
    return ids.flatMap((id) => cache.find((e) => e.id === id)?.name ?? []);
  }

  /** Entities whose name occurs in the text, plus their related entities (one hop). */
  entitiesIn(text: string): { mentioned: string[]; related: string[] } {
    const t = ` ${words(text).join(" ")} `;
    const cache = this.cachedEntities();
    const mentioned = cache.filter((e) => e.norm.length >= 3 && t.includes(` ${e.norm} `)).map((e) => e.id);
    const related = cache.filter((e) => mentioned.includes(e.id)).flatMap((e) => e.relations.map((r) => r.targetId)).filter((id) => !mentioned.includes(id));
    return { mentioned, related: [...new Set(related)] };
  }

  // ── embeddings ─────────────────────────────────────────────────────────────────────────

  async embeddingModel(): Promise<string> {
    if (this.embedModel) return this.embedModel;
    try {
      this.embedModel = this.models ? await this.models.resolve("embedding") : "none";
    } catch {
      this.embedModel = "default";
    }
    return this.embedModel;
  }

  private embedBackoff(): boolean {
    return Date.now() - this.embedFailedAt < EMBED_RETRY_MS;
  }

  /** Warns once per outage, not on every retry. */
  private embedFailed(message: string, err?: unknown): void {
    this.embedFailedAt = Date.now();
    if (!this.embedDown) this.log("warn", `${message}; search uses keywords only until embedding works again`, err === undefined ? undefined : { error: String(err) });
    this.embedDown = true;
  }

  private embedWorks(): void {
    if (this.embedDown) this.log("info", "embedding works again");
    this.embedDown = false;
  }

  scheduleEmbeddings(): void {
    if (!this.models || this.embedRunning) return;
    if (this.embedBackoff()) return;
    this.embedRunning = this.runEmbeddings()
      .catch((err: unknown) => this.embedFailed("embedding run failed", err))
      .finally(() => {
        this.embedRunning = undefined;
      });
  }

  private async runEmbeddings(): Promise<void> {
    const models = this.models;
    if (!models) return;
    const model = await this.embeddingModel();
    const attempted = new Set<number>();
    for (;;) {
      const rows = this.repo.missingVectors(model, attempted, 32);
      if (rows.length === 0) return;
      for (const r of rows) attempted.add(r.rid);
      let vecs: number[][];
      try {
        vecs = await withDeadline(models.embed(rows.map((r) => r.text)), this.limits.embedTimeoutMs, "embedding");
      } catch (err) {
        this.embedFailed("embedding failed", err);
        return;
      }
      if (vecs.length !== rows.length) {
        this.embedFailed("embedding returned the wrong number of vectors");
        return;
      }
      this.embedWorks();
      this.db.tx(() => rows.forEach((r, i) => this.repo.putVector(r.rid, model, r.textHash, vecs[i]!)));
    }
  }

  /** Waits until every item has a vector for the current embedding model (or embedding failed). */
  async flush(): Promise<void> {
    if (!this.models) return;
    this.scheduleEmbeddings();
    while (this.embedRunning) await this.embedRunning;
  }

  async embedQuery(text: string): Promise<number[] | undefined> {
    if (!this.models) return undefined;
    const key = normalizeText(text);
    const hit = this.queryCache.get(key);
    if (hit) return hit;
    if (this.embedBackoff()) return undefined;
    try {
      const [vec] = await withDeadline(this.models.embed([text]), this.limits.embedTimeoutMs, "query embedding");
      if (!vec || vec.length === 0) return undefined;
      this.embedWorks();
      if (this.queryCache.size >= 256) this.queryCache.delete(this.queryCache.keys().next().value!);
      this.queryCache.set(key, vec);
      return vec;
    } catch (err) {
      this.embedFailed("query embedding failed", err);
      return undefined;
    }
  }
}
