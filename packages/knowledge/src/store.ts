import { KnowledgeItem, LearningProposal, Watcher } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { urlKey } from "./text.ts";
import type { Snapshot } from "./types.ts";

const MIGRATIONS = [
  `CREATE TABLE knowledge_watchers (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
   CREATE TABLE knowledge_items (
     id TEXT PRIMARY KEY, url TEXT NOT NULL, url_key TEXT NOT NULL, content_hash TEXT NOT NULL UNIQUE,
     source_kind TEXT NOT NULL, trust TEXT NOT NULL, watcher_id TEXT, fetched_at TEXT NOT NULL,
     json TEXT NOT NULL, embedding BLOB);
   CREATE INDEX knowledge_items_url ON knowledge_items(url_key);
   CREATE INDEX knowledge_items_fetched ON knowledge_items(fetched_at);
   CREATE VIRTUAL TABLE knowledge_fts USING fts5(item_id UNINDEXED, title, summary, tokenize = 'unicode61 remove_diacritics 2');
   CREATE TABLE knowledge_seen (key TEXT PRIMARY KEY, watcher_id TEXT, verdict TEXT NOT NULL, at TEXT NOT NULL);
   CREATE INDEX knowledge_seen_at ON knowledge_seen(at);
   CREATE TABLE knowledge_snapshots (watcher_id TEXT PRIMARY KEY, hash TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL);
   CREATE TABLE knowledge_proposals (
     id TEXT PRIMARY KEY, run_id TEXT NOT NULL, agent_id TEXT NOT NULL, status TEXT NOT NULL,
     dedupe_key TEXT NOT NULL, created_at TEXT NOT NULL, json TEXT NOT NULL);
   CREATE INDEX knowledge_proposals_agent ON knowledge_proposals(agent_id, status);
   CREATE INDEX knowledge_proposals_run ON knowledge_proposals(run_id);
   CREATE TABLE knowledge_reflections (run_id TEXT PRIMARY KEY, at TEXT NOT NULL, proposals INTEGER NOT NULL, skipped TEXT);`,
];

export interface StoredItem {
  item: KnowledgeItem;
  embedding?: Float32Array;
  watcherId?: string;
}

export function createStore(db: Db) {
  db.migrate("knowledge", MIGRATIONS);

  const toEmbedding = (v: unknown): Float32Array | undefined => {
    if (!(v instanceof Uint8Array) || v.byteLength === 0 || v.byteLength % 4 !== 0) return undefined;
    return new Float32Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
  };
  const rowToStored = (r: { json: string; embedding: unknown; watcher_id: string | null }): StoredItem => {
    const out: StoredItem = { item: KnowledgeItem.parse(JSON.parse(r.json)) };
    const emb = toEmbedding(r.embedding);
    if (emb) out.embedding = emb;
    if (r.watcher_id) out.watcherId = r.watcher_id;
    return out;
  };

  return {
    // ── watchers
    watchers(): Watcher[] {
      return db.all<{ json: string }>("SELECT json FROM knowledge_watchers ORDER BY id").map((r) => Watcher.parse(JSON.parse(r.json)));
    },
    watcher(id: string): Watcher | undefined {
      const r = db.get<{ json: string }>("SELECT json FROM knowledge_watchers WHERE id = ?", [id]);
      return r ? Watcher.parse(JSON.parse(r.json)) : undefined;
    },
    putWatcher(w: Watcher): Watcher {
      const valid = Watcher.parse(w);
      db.run(
        "INSERT INTO knowledge_watchers (id, json, updated_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
        [valid.id, JSON.stringify(valid), new Date().toISOString()],
      );
      return valid;
    },
    deleteWatcher(id: string): boolean {
      db.run("DELETE FROM knowledge_snapshots WHERE watcher_id = ?", [id]);
      return db.run("DELETE FROM knowledge_watchers WHERE id = ?", [id]).changes > 0;
    },
    clearSnapshot(watcherId: string): void {
      db.run("DELETE FROM knowledge_snapshots WHERE watcher_id = ?", [watcherId]);
    },

    // ── items
    item(id: string): StoredItem | undefined {
      const r = db.get<{ json: string; embedding: unknown; watcher_id: string | null }>("SELECT json, embedding, watcher_id FROM knowledge_items WHERE id = ?", [id]);
      return r ? rowToStored(r) : undefined;
    },
    hasHash(hash: string): boolean {
      return db.get("SELECT 1 AS x FROM knowledge_items WHERE content_hash = ?", [hash]) !== undefined;
    },
    hasUrl(url: string): boolean {
      return db.get("SELECT 1 AS x FROM knowledge_items WHERE url_key = ?", [urlKey(url)]) !== undefined;
    },
    /** Returns undefined when an item with the same content hash already exists (e.g. stored by a concurrent run). */
    insertItem(item: KnowledgeItem, watcherId: string | undefined, embedding?: number[]): KnowledgeItem | undefined {
      const valid = KnowledgeItem.parse(item);
      return db.tx(() => {
        const inserted = db.run(
          "INSERT INTO knowledge_items (id, url, url_key, content_hash, source_kind, trust, watcher_id, fetched_at, json, embedding) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(content_hash) DO NOTHING",
          [valid.id, valid.url, urlKey(valid.url), valid.contentHash, valid.sourceKind, valid.trust, watcherId ?? null, valid.fetchedAt, JSON.stringify(valid), embedding ? new Uint8Array(new Float32Array(embedding).buffer) : null],
        );
        if (inserted.changes === 0) return undefined;
        db.run("INSERT INTO knowledge_fts (item_id, title, summary) VALUES (?, ?, ?)", [valid.id, valid.title, valid.summary]);
        return valid;
      });
    },
    updateItem(item: KnowledgeItem): KnowledgeItem {
      const valid = KnowledgeItem.parse(item);
      db.run("UPDATE knowledge_items SET trust = ?, json = ? WHERE id = ?", [valid.trust, JSON.stringify(valid), valid.id]);
      return valid;
    },
    /** Items fetched after `sinceIso`, newest first, for confirmation matching. */
    recentItems(sinceIso: string, limit = 500): StoredItem[] {
      return db
        .all<{ json: string; embedding: unknown; watcher_id: string | null }>(
          "SELECT json, embedding, watcher_id FROM knowledge_items WHERE fetched_at >= ? ORDER BY fetched_at DESC LIMIT ?",
          [sinceIso, limit],
        )
        .map(rowToStored);
    },
    allItems(limit = 5000): StoredItem[] {
      return db
        .all<{ json: string; embedding: unknown; watcher_id: string | null }>("SELECT json, embedding, watcher_id FROM knowledge_items ORDER BY fetched_at DESC LIMIT ?", [limit])
        .map(rowToStored);
    },
    /** Full-text candidates: item id -> bm25 (lower is better). */
    fullText(match: string, limit = 200): Map<string, number> {
      const rows = db.all<{ item_id: string; rank: number }>(
        "SELECT item_id, bm25(knowledge_fts) AS rank FROM knowledge_fts WHERE knowledge_fts MATCH ? ORDER BY rank LIMIT ?",
        [match, limit],
      );
      return new Map(rows.map((r) => [r.item_id, r.rank]));
    },

    // ── seen entries (relevant or not), so they are judged once
    seen(key: string): boolean {
      return db.get("SELECT 1 AS x FROM knowledge_seen WHERE key = ?", [key]) !== undefined;
    },
    markSeen(keys: string[], watcherId: string, verdict: string, at: string): void {
      for (const key of keys) {
        db.run("INSERT INTO knowledge_seen (key, watcher_id, verdict, at) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET verdict = excluded.verdict, at = excluded.at", [key, watcherId, verdict, at]);
      }
    },
    pruneSeen(beforeIso: string): void {
      db.run("DELETE FROM knowledge_seen WHERE at < ?", [beforeIso]);
    },

    // ── page snapshots
    snapshot: {
      get(watcherId: string): Snapshot | undefined {
        return db.get<Snapshot>("SELECT hash, text, at FROM knowledge_snapshots WHERE watcher_id = ?", [watcherId]);
      },
      put(watcherId: string, s: Snapshot): void {
        db.run(
          "INSERT INTO knowledge_snapshots (watcher_id, hash, text, at) VALUES (?, ?, ?, ?) ON CONFLICT(watcher_id) DO UPDATE SET hash = excluded.hash, text = excluded.text, at = excluded.at",
          [watcherId, s.hash, s.text, s.at],
        );
      },
    },

    // ── learning proposals
    proposals(status?: LearningProposal["status"]): LearningProposal[] {
      const rows = status
        ? db.all<{ json: string }>("SELECT json FROM knowledge_proposals WHERE status = ? ORDER BY created_at DESC", [status])
        : db.all<{ json: string }>("SELECT json FROM knowledge_proposals ORDER BY created_at DESC");
      return rows.map((r) => LearningProposal.parse(JSON.parse(r.json)));
    },
    proposal(id: string): LearningProposal | undefined {
      const r = db.get<{ json: string }>("SELECT json FROM knowledge_proposals WHERE id = ?", [id]);
      return r ? LearningProposal.parse(JSON.parse(r.json)) : undefined;
    },
    proposalsForRun(runId: string): LearningProposal[] {
      return db.all<{ json: string }>("SELECT json FROM knowledge_proposals WHERE run_id = ? ORDER BY created_at", [runId]).map((r) => LearningProposal.parse(JSON.parse(r.json)));
    },
    openProposalCount(agentId: string): number {
      return db.get<{ n: number }>("SELECT COUNT(*) AS n FROM knowledge_proposals WHERE agent_id = ? AND status = 'proposed'", [agentId])?.n ?? 0;
    },
    hasDuplicateProposal(agentId: string, dedupeKey: string): boolean {
      return db.get("SELECT 1 AS x FROM knowledge_proposals WHERE agent_id = ? AND dedupe_key = ? AND status IN ('proposed', 'shadow', 'active')", [agentId, dedupeKey]) !== undefined;
    },
    putProposal(p: LearningProposal, dedupeKey: string): LearningProposal {
      const valid = LearningProposal.parse(p);
      db.run(
        `INSERT INTO knowledge_proposals (id, run_id, agent_id, status, dedupe_key, created_at, json) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, json = excluded.json`,
        [valid.id, valid.runId, valid.agentId, valid.status, dedupeKey, valid.createdAt, JSON.stringify(valid)],
      );
      return valid;
    },
    setProposalStatus(id: string, status: LearningProposal["status"]): LearningProposal | undefined {
      const r = db.get<{ json: string; dedupe_key: string }>("SELECT json, dedupe_key FROM knowledge_proposals WHERE id = ?", [id]);
      if (!r) return undefined;
      const next = LearningProposal.parse({ ...JSON.parse(r.json), status });
      db.run("UPDATE knowledge_proposals SET status = ?, json = ? WHERE id = ?", [status, JSON.stringify(next), id]);
      return next;
    },
    expireProposals(beforeIso: string): number {
      const stale = db.all<{ id: string }>("SELECT id FROM knowledge_proposals WHERE status = 'proposed' AND created_at < ?", [beforeIso]);
      for (const { id } of stale) this.setProposalStatus(id, "rejected");
      return stale.length;
    },

    // ── reflections (idempotency per run)
    reflected(runId: string): boolean {
      return db.get("SELECT 1 AS x FROM knowledge_reflections WHERE run_id = ?", [runId]) !== undefined;
    },
    markReflected(runId: string, at: string, proposals: number, skipped?: string): void {
      db.run("INSERT OR REPLACE INTO knowledge_reflections (run_id, at, proposals, skipped) VALUES (?, ?, ?, ?)", [runId, at, proposals, skipped ?? null]);
    },
  };
}

export type KnowledgeStore = ReturnType<typeof createStore>;
