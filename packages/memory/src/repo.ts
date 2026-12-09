import type { SQLInputValue } from "node:sqlite";
import { Entity, MemoryItem, MemoryJournalEntry, type MemoryKind, type MemoryScope } from "@teambot/contracts";
import { fromJson, toJson, type Db } from "@teambot/store";
import { MIGRATIONS } from "./schema.ts";
import { contentHash, sha256 } from "./text.ts";
import { toBlob } from "./vectors.ts";

export interface StoredItem {
  rid: number;
  item: MemoryItem;
  file?: string;
  position?: number;
  useCount: number;
  /** Distinct (UTC) days on which the item was recalled. */
  useDays: number;
  lastUsedAt?: string;
  untrusted: boolean;
}

export interface Placement {
  file?: string | undefined;
  position?: number | undefined;
  untrusted?: boolean | undefined;
}

export interface Filter {
  now: string;
  kinds?: MemoryKind[] | undefined;
  includeExpired?: boolean | undefined;
  /** Agent visibility: global + this agent's private items + its team's items. */
  visibleTo?: { agentId: string; teamId?: string | undefined } | undefined;
  scope?: Partial<MemoryScope> | undefined;
  excludeUntrusted?: boolean | undefined;
}

interface ItemRow {
  rid: number;
  json: string;
  file: string | null;
  position: number | null;
  use_count: number;
  use_days: number;
  last_used_at: string | null;
  untrusted: number;
}

interface JournalRow {
  id: string;
  op: string;
  item_id: string;
  before_json: string | null;
  after_json: string | null;
  actor: string;
  at: string;
  undone: number;
  batch: string | null;
}

const ITEM_COLS = "i.rid, i.json, i.file, i.position, i.use_count, i.use_days, i.last_used_at, i.untrusted";

/** Errors SQLite raises for a MATCH expression it cannot parse; every other SQL error is a real failure. */
const FTS_QUERY_ERROR = /^(?:fts5: |unterminated string|unknown special query|malformed MATCH)/;

function ftsOnly<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof Error && FTS_QUERY_ERROR.test(err.message)) return fallback;
    throw err;
  }
}

export const embedText = (item: MemoryItem): string => (item.title ? `${item.title}\n${item.content}` : item.content);

export class Repo {
  readonly db: Db;

  constructor(db: Db) {
    this.db = db;
    db.migrate("memory", MIGRATIONS);
  }

  private stored(r: ItemRow): StoredItem {
    const out: StoredItem = {
      rid: r.rid,
      item: MemoryItem.parse(JSON.parse(r.json)),
      useCount: r.use_count,
      useDays: r.use_days,
      untrusted: r.untrusted === 1,
    };
    if (r.file !== null) out.file = r.file;
    if (r.position !== null) out.position = r.position;
    if (r.last_used_at !== null) out.lastUsedAt = r.last_used_at;
    return out;
  }

  byId(id: string): StoredItem | undefined {
    const r = this.db.get<ItemRow>(`SELECT ${ITEM_COLS} FROM memory_items i WHERE i.id = ?`, [id]);
    return r ? this.stored(r) : undefined;
  }

  byRid(rid: number): StoredItem | undefined {
    const r = this.db.get<ItemRow>(`SELECT ${ITEM_COLS} FROM memory_items i WHERE i.rid = ?`, [rid]);
    return r ? this.stored(r) : undefined;
  }

  byRids(rids: number[]): Map<number, StoredItem> {
    const out = new Map<number, StoredItem>();
    for (let i = 0; i < rids.length; i += 500) {
      const chunk = rids.slice(i, i + 500);
      const rows = this.db.all<ItemRow>(`SELECT ${ITEM_COLS} FROM memory_items i WHERE i.rid IN (${chunk.map(() => "?").join(",")})`, chunk);
      for (const r of rows) out.set(r.rid, this.stored(r));
    }
    return out;
  }

  list(filter: Filter, order = "i.updated_at DESC", limit = 1000): StoredItem[] {
    const w = where(filter);
    return this.db.all<ItemRow>(`SELECT ${ITEM_COLS} FROM memory_items i WHERE ${w.sql} ORDER BY ${order} LIMIT ?`, [...w.params, limit]).map((r) => this.stored(r));
  }

  /** Items of a Markdown file, in file order. */
  listFile(file: string, activeOnly = true): StoredItem[] {
    const rows = this.db.all<ItemRow>(
      `SELECT ${ITEM_COLS} FROM memory_items i WHERE i.file = ? ${activeOnly ? "AND i.valid_until IS NULL AND i.superseded_by IS NULL" : ""} ORDER BY i.position, i.created_at`,
      [file],
    );
    return rows.map((r) => this.stored(r));
  }

  files(): string[] {
    return this.db.all<{ file: string }>("SELECT DISTINCT file FROM memory_items WHERE file IS NOT NULL").map((r) => r.file);
  }

  maxPosition(file: string): number {
    return this.db.get<{ p: number | null }>("SELECT MAX(position) AS p FROM memory_items WHERE file = ?", [file])?.p ?? 0;
  }

  insert(item: MemoryItem, place: Placement = {}, entityNames: string[] = []): StoredItem {
    const { lastInsertRowid } = this.db.run(
      `INSERT INTO memory_items (id, kind, scope_level, agent_id, team_id, project_id, content, content_hash, text_hash, json, valid_until,
         superseded_by, pinned, untrusted, file, position, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [...this.columns(item), place.untrusted ? 1 : 0, place.file ?? null, place.position ?? null, item.createdAt, item.updatedAt],
    );
    this.indexText(lastInsertRowid, item, entityNames, false);
    this.setLinks(lastInsertRowid, item.entityIds);
    return this.byId(item.id)!;
  }

  /** Replaces the stored state of an existing item (same rid, use statistics kept). */
  replace(item: MemoryItem, place: Placement = {}, entityNames: string[] = []): StoredItem {
    const cur = this.db.get<{ rid: number; file: string | null; position: number | null; untrusted: number }>(
      "SELECT rid, file, position, untrusted FROM memory_items WHERE id = ?",
      [item.id],
    );
    if (!cur) throw new Error(`memory item ${item.id} not found`);
    const [, ...rest] = this.columns(item);
    this.db.run(
      `UPDATE memory_items SET kind = ?, scope_level = ?, agent_id = ?, team_id = ?, project_id = ?, content = ?, content_hash = ?, text_hash = ?,
         json = ?, valid_until = ?, superseded_by = ?, pinned = ?, untrusted = ?, file = ?, position = ?, updated_at = ? WHERE id = ?`,
      [
        ...rest,
        place.untrusted === undefined ? cur.untrusted : place.untrusted ? 1 : 0,
        "file" in place ? (place.file ?? null) : cur.file,
        "position" in place ? (place.position ?? null) : cur.position,
        item.updatedAt,
        item.id,
      ],
    );
    this.indexText(cur.rid, item, entityNames, true);
    this.setLinks(cur.rid, item.entityIds);
    return this.byId(item.id)!;
  }

  setPosition(id: string, position: number): void {
    this.db.run("UPDATE memory_items SET position = ? WHERE id = ?", [position, id]);
  }

  /** Hard delete: item row, FTS row, vector row and entity links. */
  remove(id: string): boolean {
    const row = this.db.get<{ rid: number }>("SELECT rid FROM memory_items WHERE id = ?", [id]);
    if (!row) return false;
    this.db.run("DELETE FROM memory_fts WHERE rowid = ?", [row.rid]);
    this.db.run("DELETE FROM memory_vectors WHERE rid = ?", [row.rid]);
    this.db.run("DELETE FROM memory_item_entities WHERE rid = ?", [row.rid]);
    this.db.run("DELETE FROM memory_items WHERE rid = ?", [row.rid]);
    return true;
  }

  /** Items dream() merged into this one (superseded and tagged "merged"), following merges of merges. */
  mergedInto(id: string): StoredItem[] {
    const out: StoredItem[] = [];
    const seen = new Set([id]);
    const queue = [id];
    while (queue.length > 0) {
      const next = queue.pop()!;
      for (const r of this.db.all<ItemRow>(`SELECT ${ITEM_COLS} FROM memory_items i WHERE i.superseded_by = ?`, [next])) {
        const s = this.stored(r);
        if (seen.has(s.item.id) || !s.item.tags.includes("merged")) continue;
        seen.add(s.item.id);
        out.push(s);
        queue.push(s.item.id);
      }
    }
    return out;
  }

  /** Counts a recall; use_days grows once per UTC day (SQLite evaluates the SET list against the old row). */
  bumpUse(rids: number[], at: string): void {
    for (const rid of rids) {
      this.db.run(
        `UPDATE memory_items SET use_count = use_count + 1,
           use_days = use_days + CASE WHEN last_used_at IS NULL OR substr(last_used_at, 1, 10) <> substr(?, 1, 10) THEN 1 ELSE 0 END,
           last_used_at = ? WHERE rid = ?`,
        [at, at, rid],
      );
    }
  }

  setUse(id: string, useCount: number, useDays: number, lastUsedAt: string | undefined): void {
    this.db.run("UPDATE memory_items SET use_count = ?, use_days = ?, last_used_at = ? WHERE id = ?", [useCount, useDays, lastUsedAt ?? null, id]);
  }

  findByHash(hash: string, filter: Filter): StoredItem[] {
    const w = where(filter);
    return this.db.all<ItemRow>(`SELECT ${ITEM_COLS} FROM memory_items i WHERE i.content_hash = ? AND ${w.sql}`, [hash, ...w.params]).map((r) => this.stored(r));
  }

  private columns(item: MemoryItem): SQLInputValue[] {
    return [
      item.id,
      item.kind,
      item.scope.level,
      item.scope.agentId ?? null,
      item.scope.teamId ?? null,
      item.scope.projectId ?? null,
      item.content,
      contentHash(item.content),
      sha256(embedText(item)),
      toJson(item),
      item.validUntil ?? null,
      item.supersededBy ?? null,
      item.pinned ? 1 : 0,
    ];
  }

  private indexText(rid: number, item: MemoryItem, entityNames: string[], replace: boolean): void {
    if (replace) this.db.run("DELETE FROM memory_fts WHERE rowid = ?", [rid]);
    this.db.run("INSERT INTO memory_fts (rowid, title, content, tags) VALUES (?, ?, ?, ?)", [
      rid,
      item.title ?? "",
      item.content,
      [...item.tags, ...entityNames].join(" "),
    ]);
  }

  private setLinks(rid: number, entityIds: string[]): void {
    this.db.run("DELETE FROM memory_item_entities WHERE rid = ?", [rid]);
    for (const e of new Set(entityIds)) this.db.run("INSERT OR IGNORE INTO memory_item_entities (rid, entity_id) VALUES (?, ?)", [rid, e]);
  }

  // ── search primitives ──────────────────────────────────────────────────────────────────

  keyword(match: string, filter: Filter, limit: number): { rid: number; bm25: number }[] {
    const w = where(filter);
    return ftsOnly(
      () =>
        this.db.all<{ rid: number; bm25: number }>(
          `SELECT i.rid AS rid, bm25(memory_fts, 3.0, 1.0, 1.5) AS bm25 FROM memory_fts JOIN memory_items i ON i.rid = memory_fts.rowid
           WHERE memory_fts MATCH ? AND ${w.sql} ORDER BY bm25 LIMIT ?`,
          [match, ...w.params, limit],
        ),
      [],
    );
  }

  /** Number of items whose text matches an FTS expression (for IDF). */
  docFreq(match: string): number {
    return ftsOnly(() => this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_fts WHERE memory_fts MATCH ?", [match])?.n ?? 0, 0);
  }

  docCount(): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_items")?.n ?? 0;
  }

  vectorRows(filter: Filter, model: string, dim: number): { rid: number; vec: Uint8Array }[] {
    const w = where(filter);
    return this.db.all<{ rid: number; vec: Uint8Array }>(
      `SELECT v.rid AS rid, v.vec AS vec FROM memory_vectors v JOIN memory_items i ON i.rid = v.rid WHERE v.model = ? AND v.dim = ? AND ${w.sql}`,
      [model, dim, ...w.params],
    );
  }

  vectorNearestSql(filter: Filter, model: string, query: number[], limit: number): { rid: number; sim: number }[] {
    const w = where(filter);
    return this.db.all<{ rid: number; sim: number }>(
      `SELECT v.rid AS rid, 1.0 - vec_distance_cosine(v.vec, ?) AS sim FROM memory_vectors v JOIN memory_items i ON i.rid = v.rid
       WHERE v.model = ? AND v.dim = ? AND ${w.sql} ORDER BY sim DESC LIMIT ?`,
      [toBlob(query), model, query.length, ...w.params, limit],
    );
  }

  vectorOf(rid: number, model: string): Uint8Array | undefined {
    return this.db.get<{ vec: Uint8Array }>("SELECT vec FROM memory_vectors WHERE rid = ? AND model = ?", [rid, model])?.vec;
  }

  /** The embedding model most stored vectors belong to (the model in use before a restart). */
  dominantVectorModel(): string | undefined {
    return this.db.get<{ model: string }>("SELECT model, COUNT(*) AS n FROM memory_vectors GROUP BY model ORDER BY n DESC LIMIT 1")?.model;
  }

  /** Items without a current vector: none yet, text changed, or (when model is known) made by another model. */
  missingVectors(model: string | undefined, skip: Set<number>, limit: number): { rid: number; text: string; textHash: string }[] {
    const rows = this.db.all<{ rid: number; json: string; text_hash: string }>(
      `SELECT i.rid, i.json, i.text_hash FROM memory_items i LEFT JOIN memory_vectors v ON v.rid = i.rid
       WHERE v.rid IS NULL OR v.text_hash != i.text_hash OR (? IS NOT NULL AND v.model != ?) ORDER BY i.rid LIMIT ?`,
      [model ?? null, model ?? null, limit + skip.size],
    );
    return rows
      .filter((r) => !skip.has(r.rid))
      .slice(0, limit)
      .map((r) => ({ rid: r.rid, text: embedText(MemoryItem.parse(JSON.parse(r.json))), textHash: r.text_hash }));
  }

  putVector(rid: number, model: string, textHash: string, vec: number[]): boolean {
    const cur = this.db.get<{ text_hash: string }>("SELECT text_hash FROM memory_items WHERE rid = ?", [rid]);
    if (!cur || cur.text_hash !== textHash) return false;
    this.db.run(
      `INSERT INTO memory_vectors (rid, model, dim, text_hash, vec) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(rid) DO UPDATE SET model = excluded.model, dim = excluded.dim, text_hash = excluded.text_hash, vec = excluded.vec`,
      [rid, model, vec.length, textHash, toBlob(vec)],
    );
    return true;
  }

  countVectors(model?: string): number {
    return model === undefined
      ? (this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_vectors")?.n ?? 0)
      : (this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM memory_vectors WHERE model = ?", [model])?.n ?? 0);
  }

  // ── entities ───────────────────────────────────────────────────────────────────────────

  entities(): Entity[] {
    return this.db.all<{ json: string }>("SELECT json FROM memory_entities ORDER BY name").map((r) => Entity.parse(JSON.parse(r.json)));
  }

  entity(id: string): Entity | undefined {
    const r = this.db.get<{ json: string }>("SELECT json FROM memory_entities WHERE id = ?", [id]);
    return r ? Entity.parse(JSON.parse(r.json)) : undefined;
  }

  /** auto = created implicitly; an explicit upsert (auto false) marks an entity as kept for good. */
  putEntity(e: Entity, norm: string, at: string, auto: boolean): void {
    this.db.run(
      `INSERT INTO memory_entities (id, type, name, norm, json, updated_at, auto) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET type = excluded.type, name = excluded.name, norm = excluded.norm, json = excluded.json,
         updated_at = excluded.updated_at, auto = CASE WHEN excluded.auto = 0 THEN 0 ELSE memory_entities.auto END`,
      [e.id, e.type, e.name, norm, toJson(e), at, auto ? 1 : 0],
    );
  }

  /** Implicitly created entities no item links to any more. */
  orphanAutoEntities(): string[] {
    return this.db
      .all<{ id: string }>("SELECT id FROM memory_entities WHERE auto = 1 AND id NOT IN (SELECT entity_id FROM memory_item_entities)")
      .map((r) => r.id);
  }

  removeEntities(ids: string[]): void {
    for (const id of ids) this.db.run("DELETE FROM memory_entities WHERE id = ?", [id]);
  }

  itemsForEntities(entityIds: string[], filter: Filter, limit: number): { rid: number; entityId: string }[] {
    if (entityIds.length === 0) return [];
    const w = where(filter);
    return this.db.all<{ rid: number; entityId: string }>(
      `SELECT l.rid AS rid, l.entity_id AS entityId FROM memory_item_entities l JOIN memory_items i ON i.rid = l.rid
       WHERE l.entity_id IN (${entityIds.map(() => "?").join(",")}) AND ${w.sql} ORDER BY i.updated_at DESC LIMIT ?`,
      [...entityIds, ...w.params, limit],
    );
  }

  ridsMatching(match: string): number[] {
    return ftsOnly(() => this.db.all<{ rid: number }>("SELECT rowid AS rid FROM memory_fts WHERE memory_fts MATCH ?", [match]).map((r) => r.rid), []);
  }

  // ── journal ────────────────────────────────────────────────────────────────────────────

  addJournal(e: MemoryJournalEntry): void {
    this.db.run("INSERT INTO memory_journal (id, op, item_id, before_json, after_json, actor, at, undone, batch) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", [
      e.id,
      e.op,
      e.itemId,
      e.before ? toJson(e.before) : null,
      e.after ? toJson(e.after) : null,
      e.actor,
      e.at,
      e.undone ? 1 : 0,
      e.batchId ?? null,
    ]);
  }

  private entry(r: JournalRow): MemoryJournalEntry {
    return MemoryJournalEntry.parse({
      id: r.id,
      op: r.op,
      itemId: r.item_id,
      before: r.before_json ? fromJson(r.before_json, undefined) : undefined,
      after: r.after_json ? fromJson(r.after_json, undefined) : undefined,
      actor: r.actor,
      at: r.at,
      batchId: r.batch ?? undefined,
      undone: r.undone === 1,
    });
  }

  journal(limit: number): MemoryJournalEntry[] {
    return this.db.all<JournalRow>("SELECT * FROM memory_journal ORDER BY seq DESC LIMIT ?", [limit]).map((r) => this.entry(r));
  }

  history(itemId: string): MemoryJournalEntry[] {
    return this.db.all<JournalRow>("SELECT * FROM memory_journal WHERE item_id = ? ORDER BY seq DESC", [itemId]).map((r) => this.entry(r));
  }

  journalEntry(id: string): MemoryJournalEntry | undefined {
    const r = this.db.get<JournalRow>("SELECT * FROM memory_journal WHERE id = ?", [id]);
    return r ? this.entry(r) : undefined;
  }

  /** The entry recorded right after this one, if it is about itemId (supersede is followed by the successor's create). */
  followingEntry(journalId: string, itemId: string): MemoryJournalEntry | undefined {
    const r = this.db.get<JournalRow>(
      "SELECT j.* FROM memory_journal j WHERE j.seq = (SELECT seq + 1 FROM memory_journal WHERE id = ?) AND j.item_id = ?",
      [journalId, itemId],
    );
    return r ? this.entry(r) : undefined;
  }

  precedingEntry(journalId: string): MemoryJournalEntry | undefined {
    const r = this.db.get<JournalRow>("SELECT j.* FROM memory_journal j WHERE j.seq = (SELECT seq - 1 FROM memory_journal WHERE id = ?)", [journalId]);
    return r ? this.entry(r) : undefined;
  }

  journalBatch(batch: string): MemoryJournalEntry[] {
    return this.db.all<JournalRow>("SELECT * FROM memory_journal WHERE batch = ? ORDER BY seq DESC", [batch]).map((r) => this.entry(r));
  }

  markUndone(id: string): void {
    this.db.run("UPDATE memory_journal SET undone = 1 WHERE id = ?", [id]);
  }

  /** Forget is a real delete: earlier journal snapshots of the item lose their content too. */
  scrubJournal(itemId: string): void {
    this.db.run("UPDATE memory_journal SET before_json = NULL, after_json = NULL WHERE item_id = ?", [itemId]);
  }

  /** Drops journal entries older than cutoff, except the newest entry of every item that still exists. */
  pruneJournal(cutoff: string): number {
    return this.db.run(
      `DELETE FROM memory_journal WHERE at < ? AND seq NOT IN (
         SELECT MAX(j.seq) FROM memory_journal j JOIN memory_items i ON i.id = j.item_id GROUP BY j.item_id)`,
      [cutoff],
    ).changes;
  }

  // ── forgotten + files ──────────────────────────────────────────────────────────────────

  addForgotten(hash: string, at: string): void {
    this.db.run("INSERT OR IGNORE INTO memory_forgotten (hash, at) VALUES (?, ?)", [hash, at]);
  }

  isForgotten(hash: string): boolean {
    return this.db.get("SELECT 1 AS x FROM memory_forgotten WHERE hash = ?", [hash]) !== undefined;
  }

  fileHash(path: string): string | undefined {
    return this.db.get<{ hash: string }>("SELECT hash FROM memory_files WHERE path = ?", [path])?.hash;
  }

  setFileHash(path: string, hash: string, at: string): void {
    this.db.run("INSERT INTO memory_files (path, hash, synced_at) VALUES (?, ?, ?) ON CONFLICT(path) DO UPDATE SET hash = excluded.hash, synced_at = excluded.synced_at", [
      path,
      hash,
      at,
    ]);
  }
}

/** SQL WHERE clause over memory_items aliased as "i". */
export function where(f: Filter): { sql: string; params: SQLInputValue[] } {
  const parts: string[] = ["1 = 1"];
  const params: SQLInputValue[] = [];
  if (f.kinds && f.kinds.length > 0) {
    parts.push(`i.kind IN (${f.kinds.map(() => "?").join(",")})`);
    params.push(...f.kinds);
  }
  if (!f.includeExpired) {
    parts.push("(i.valid_until IS NULL OR i.valid_until > ?) AND i.superseded_by IS NULL");
    params.push(f.now);
  }
  if (f.visibleTo) {
    if (f.visibleTo.teamId) {
      parts.push("(i.scope_level = 'global' OR (i.scope_level = 'private' AND i.agent_id = ?) OR (i.scope_level = 'team' AND i.team_id = ?))");
      params.push(f.visibleTo.agentId, f.visibleTo.teamId);
    } else {
      parts.push("(i.scope_level = 'global' OR (i.scope_level = 'private' AND i.agent_id = ?))");
      params.push(f.visibleTo.agentId);
    }
  }
  const s = f.scope;
  if (s?.level) {
    parts.push("i.scope_level = ?");
    params.push(s.level);
  }
  if (s?.agentId) {
    parts.push("i.agent_id = ?");
    params.push(s.agentId);
  }
  if (s?.teamId) {
    parts.push("i.team_id = ?");
    params.push(s.teamId);
  }
  if (s?.projectId) {
    parts.push("(i.project_id = ? OR i.project_id IS NULL)");
    params.push(s.projectId);
  }
  if (f.excludeUntrusted) parts.push("i.untrusted = 0");
  return { sql: parts.join(" AND "), params };
}
