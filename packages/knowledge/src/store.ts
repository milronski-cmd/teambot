import { KnowledgeItem, LearningProposal, Trust, Watcher, type Clock } from "@teambot/contracts";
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
  // v2: vectors carry their model; disagreeing sources; proposals without a run (forwarded links) and their
  // activation. Old "fwd_<hash>" pseudo run ids become source "forwarded"; the skill id of old skill patches moves
  // from the diff header into target.
  `ALTER TABLE knowledge_items ADD COLUMN embedding_model TEXT;
   ALTER TABLE knowledge_items ADD COLUMN disputes TEXT NOT NULL DEFAULT '[]';
   CREATE INDEX knowledge_items_model ON knowledge_items(embedding_model, fetched_at);
   UPDATE knowledge_items SET json = json_set(json, '$.sourceTrust', trust)
     WHERE json_extract(json, '$.sourceTrust') IS NULL AND json_array_length(json, '$.confirmations') = 0;
   CREATE TABLE knowledge_proposals_v2 (
     id TEXT PRIMARY KEY, run_id TEXT, agent_id TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL,
     dedupe_key TEXT NOT NULL, created_at TEXT NOT NULL, json TEXT NOT NULL, extra TEXT NOT NULL DEFAULT '{}');
   INSERT INTO knowledge_proposals_v2 (id, run_id, agent_id, status, source, dedupe_key, created_at, json)
     SELECT id,
       CASE WHEN substr(run_id, 1, 4) = 'fwd_' THEN NULL ELSE run_id END,
       agent_id, status,
       CASE WHEN substr(run_id, 1, 4) = 'fwd_' THEN 'forwarded' ELSE 'run' END,
       dedupe_key, created_at,
       CASE WHEN substr(run_id, 1, 4) = 'fwd_' THEN json_set(json_remove(json, '$.runId'), '$.source', 'forwarded')
            ELSE json_set(json, '$.source', 'run') END
     FROM knowledge_proposals;
   UPDATE knowledge_proposals_v2
     SET json = json_set(json, '$.target', substr(json_extract(json, '$.diff'), 11, instr(json_extract(json, '$.diff'), char(10)) - 11))
     WHERE json_extract(json, '$.kind') = 'skill-patch' AND json_extract(json, '$.target') IS NULL
       AND substr(json_extract(json, '$.diff'), 1, 10) = '--- skill:' AND instr(json_extract(json, '$.diff'), char(10)) > 11;
   DROP TABLE knowledge_proposals;
   ALTER TABLE knowledge_proposals_v2 RENAME TO knowledge_proposals;
   CREATE INDEX knowledge_proposals_agent ON knowledge_proposals(agent_id, status);
   CREATE INDEX knowledge_proposals_run ON knowledge_proposals(run_id);
   CREATE INDEX knowledge_proposals_created ON knowledge_proposals(status, created_at);
   CREATE INDEX knowledge_reflections_at ON knowledge_reflections(at);`,
];

/** An independent source that disagrees with an item (see trust.ts). */
export interface Dispute {
  url: string;
  trust: Trust;
  at: string;
}

export interface StoredItem {
  item: KnowledgeItem;
  embedding?: Float32Array;
  embeddingModel?: string;
  watcherId?: string;
  disputes: Dispute[];
}

export interface SkillEdit {
  find: string;
  replace: string;
}

/** What the knowledge service did with a proposal in the owning service (memory item, skill version). */
export interface Activation {
  at: string;
  memoryItemId?: string;
  skillId?: string;
  skillVersion?: string;
  note?: string;
}

/** Package-private data kept next to a LearningProposal. */
export interface ProposalExtra {
  /** skill-patch: exact find/replace edits on the skill body (diff shows them for people). */
  edits?: SkillEdit[];
  /** forwarded: the link the proposal came from. */
  sourceUrl?: string;
  /** The task of the run the proposal came from. */
  taskId?: string;
  /** skill-patch: later tasks ("run:<id>" for a run without one) that proposed the same patch while it waited. */
  support?: string[];
  activation?: Activation;
}

export interface StoredProposal {
  proposal: LearningProposal;
  extra: ProposalExtra;
}

type ItemRow = { json: string; embedding: unknown; embedding_model: string | null; watcher_id: string | null; disputes: string | null };
const ITEM_COLUMNS = "json, embedding, embedding_model, watcher_id, disputes";

function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

const toEmbedding = (v: unknown): Float32Array | undefined => {
  if (!(v instanceof Uint8Array) || v.byteLength === 0 || v.byteLength % 4 !== 0) return undefined;
  return new Float32Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
};
const vectorBlob = (v: ArrayLike<number>) => new Uint8Array(new Float32Array(v).buffer);

export function createStore(db: Db, now: Clock) {
  db.migrate("knowledge", MIGRATIONS);

  const rowToStored = (r: ItemRow): StoredItem => {
    const out: StoredItem = { item: KnowledgeItem.parse(JSON.parse(r.json)), disputes: parseJson<Dispute[]>(r.disputes, []) };
    const emb = toEmbedding(r.embedding);
    if (emb && r.embedding_model) {
      out.embedding = emb;
      out.embeddingModel = r.embedding_model;
    }
    if (r.watcher_id) out.watcherId = r.watcher_id;
    return out;
  };
  const rowToProposal = (r: { json: string; extra: string | null }): StoredProposal => ({
    proposal: LearningProposal.parse(JSON.parse(r.json)),
    extra: parseJson<ProposalExtra>(r.extra, {}),
  });

  const store = {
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
        [valid.id, JSON.stringify(valid), now().toISOString()],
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
      const r = db.get<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM knowledge_items WHERE id = ?`, [id]);
      return r ? rowToStored(r) : undefined;
    },
    items(ids: string[]): StoredItem[] {
      const out: StoredItem[] = [];
      for (let i = 0; i < ids.length; i += 500) {
        const chunk = ids.slice(i, i + 500);
        out.push(...db.all<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM knowledge_items WHERE id IN (${chunk.map(() => "?").join(",")})`, chunk).map(rowToStored));
      }
      return out;
    },
    hasHash(hash: string): boolean {
      return db.get("SELECT 1 AS x FROM knowledge_items WHERE content_hash = ?", [hash]) !== undefined;
    },
    hasUrl(url: string): boolean {
      return db.get("SELECT 1 AS x FROM knowledge_items WHERE url_key = ?", [urlKey(url)]) !== undefined;
    },
    /** Returns undefined when an item with the same content hash already exists (e.g. stored by a concurrent run). */
    insertItem(item: KnowledgeItem, watcherId: string | undefined, embedding?: { vector: ArrayLike<number>; model: string }): KnowledgeItem | undefined {
      const valid = KnowledgeItem.parse(item);
      return db.tx(() => {
        const inserted = db.run(
          `INSERT INTO knowledge_items (id, url, url_key, content_hash, source_kind, trust, watcher_id, fetched_at, json, embedding, embedding_model)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(content_hash) DO NOTHING`,
          [
            valid.id,
            valid.url,
            urlKey(valid.url),
            valid.contentHash,
            valid.sourceKind,
            valid.trust,
            watcherId ?? null,
            valid.fetchedAt,
            JSON.stringify(valid),
            embedding ? vectorBlob(embedding.vector) : null,
            embedding ? embedding.model : null,
          ],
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
    setEmbedding(id: string, vector: ArrayLike<number>, model: string): void {
      db.run("UPDATE knowledge_items SET embedding = ?, embedding_model = ? WHERE id = ?", [vectorBlob(vector), model, id]);
    },
    /** Items without a vector of `model` (never embedded, or embedded by another model), newest first. */
    staleEmbeddings(model: string, limit: number): { id: string; text: string }[] {
      return db
        .all<{ id: string; json: string }>(
          "SELECT id, json FROM knowledge_items WHERE embedding_model IS NULL OR embedding_model <> ? ORDER BY fetched_at DESC LIMIT ?",
          [model, limit],
        )
        .map((r) => {
          const it = KnowledgeItem.parse(JSON.parse(r.json));
          return { id: r.id, text: `${it.title}\n${it.summary}` };
        });
    },
    /** Vectors of one embedding model only, newest first; vectors of other models are never compared with them. */
    vectors(model: string, limit: number): { id: string; embedding: Float32Array }[] {
      return db
        .all<{ id: string; embedding: unknown }>("SELECT id, embedding FROM knowledge_items WHERE embedding_model = ? ORDER BY fetched_at DESC LIMIT ?", [model, limit])
        .flatMap((r) => {
          const e = toEmbedding(r.embedding);
          return e ? [{ id: r.id, embedding: e }] : [];
        });
    },
    /** Items fetched after `sinceIso`, newest first, for confirmation matching. */
    recentItems(sinceIso: string, limit = 500): StoredItem[] {
      return db.all<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM knowledge_items WHERE fetched_at >= ? ORDER BY fetched_at DESC LIMIT ?`, [sinceIso, limit]).map(rowToStored);
    },
    latestItems(limit: number): StoredItem[] {
      return db.all<ItemRow>(`SELECT ${ITEM_COLUMNS} FROM knowledge_items ORDER BY fetched_at DESC LIMIT ?`, [limit]).map(rowToStored);
    },
    /** Full-text candidates: item id -> bm25 (lower is better). */
    fullText(match: string, limit = 200): Map<string, number> {
      const rows = db.all<{ item_id: string; rank: number }>(
        "SELECT item_id, bm25(knowledge_fts) AS rank FROM knowledge_fts WHERE knowledge_fts MATCH ? ORDER BY rank LIMIT ?",
        [match, limit],
      );
      return new Map(rows.map((r) => [r.item_id, r.rank]));
    },
    addDispute(id: string, d: Dispute): Dispute[] {
      const r = db.get<{ disputes: string | null }>("SELECT disputes FROM knowledge_items WHERE id = ?", [id]);
      if (!r) return [];
      const list = parseJson<Dispute[]>(r.disputes, []);
      if (list.some((x) => x.url === d.url)) return list;
      const next = [...list, d];
      db.run("UPDATE knowledge_items SET disputes = ? WHERE id = ?", [JSON.stringify(next), id]);
      return next;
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
        ? db.all<{ json: string; extra: string }>("SELECT json, extra FROM knowledge_proposals WHERE status = ? ORDER BY created_at DESC, id", [status])
        : db.all<{ json: string; extra: string }>("SELECT json, extra FROM knowledge_proposals ORDER BY created_at DESC, id");
      return rows.map((r) => rowToProposal(r).proposal);
    },
    proposal(id: string): StoredProposal | undefined {
      const r = db.get<{ json: string; extra: string }>("SELECT json, extra FROM knowledge_proposals WHERE id = ?", [id]);
      return r ? rowToProposal(r) : undefined;
    },
    proposalsForRun(runId: string): LearningProposal[] {
      return db.all<{ json: string; extra: string }>("SELECT json, extra FROM knowledge_proposals WHERE run_id = ? ORDER BY created_at, id", [runId]).map((r) => rowToProposal(r).proposal);
    },
    proposalsForAgent(agentId: string): LearningProposal[] {
      return db.all<{ json: string; extra: string }>("SELECT json, extra FROM knowledge_proposals WHERE agent_id = ? ORDER BY created_at DESC", [agentId]).map((r) => rowToProposal(r).proposal);
    },
    /** Proposals handed to the skills service for this skill (shadow or active), to mirror skill.version events. */
    proposalsForSkill(skillId: string): StoredProposal[] {
      return db
        .all<{ json: string; extra: string }>(
          "SELECT json, extra FROM knowledge_proposals WHERE status IN ('shadow', 'active') AND json_extract(extra, '$.activation.skillId') = ?",
          [skillId],
        )
        .map(rowToProposal);
    },
    /** Skill patches for this skill created at or after `sinceIso`, any agent and status. */
    skillPatchesFor(skillId: string, sinceIso: string): StoredProposal[] {
      return db
        .all<{ json: string; extra: string }>(
          "SELECT json, extra FROM knowledge_proposals WHERE json_extract(json, '$.kind') = 'skill-patch' AND json_extract(json, '$.target') = ? AND created_at >= ?",
          [skillId, sinceIso],
        )
        .map(rowToProposal);
    },
    openProposalCount(agentId: string): number {
      return db.get<{ n: number }>("SELECT COUNT(*) AS n FROM knowledge_proposals WHERE agent_id = ? AND status = 'proposed'", [agentId])?.n ?? 0;
    },
    /** Any kept proposal with this key, whatever its status: a rejected lesson is not proposed again. */
    hasDuplicateProposal(agentId: string, dedupeKey: string): boolean {
      return db.get("SELECT 1 AS x FROM knowledge_proposals WHERE agent_id = ? AND dedupe_key = ?", [agentId, dedupeKey]) !== undefined;
    },
    putProposal(p: LearningProposal, dedupeKey: string, extra: ProposalExtra = {}): LearningProposal {
      const valid = LearningProposal.parse(p);
      db.run(
        `INSERT INTO knowledge_proposals (id, run_id, agent_id, status, source, dedupe_key, created_at, json, extra) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, json = excluded.json, extra = excluded.extra`,
        [valid.id, valid.runId ?? null, valid.agentId, valid.status, valid.source, dedupeKey, valid.createdAt, JSON.stringify(valid), JSON.stringify(extra)],
      );
      return valid;
    },
    updateProposal(p: LearningProposal, extra?: ProposalExtra): LearningProposal {
      const valid = LearningProposal.parse(p);
      if (extra) db.run("UPDATE knowledge_proposals SET status = ?, json = ?, extra = ? WHERE id = ?", [valid.status, JSON.stringify(valid), JSON.stringify(extra), valid.id]);
      else db.run("UPDATE knowledge_proposals SET status = ?, json = ? WHERE id = ?", [valid.status, JSON.stringify(valid), valid.id]);
      return valid;
    },
    expireProposals(beforeIso: string): number {
      const stale = db.all<{ json: string; extra: string }>("SELECT json, extra FROM knowledge_proposals WHERE status = 'proposed' AND created_at < ?", [beforeIso]);
      for (const r of stale) {
        const { proposal } = rowToProposal(r);
        store.updateProposal({ ...proposal, status: "rejected" });
      }
      return stale.length;
    },
    /** Deletes rejected and rolled-back proposals and reflection records older than `beforeIso`. */
    prune(beforeIso: string): void {
      db.run("DELETE FROM knowledge_proposals WHERE status IN ('rejected', 'rolled-back') AND created_at < ?", [beforeIso]);
      db.run("DELETE FROM knowledge_reflections WHERE at < ?", [beforeIso]);
    },

    // ── reflections (idempotency per run)
    reflected(runId: string): boolean {
      return db.get("SELECT 1 AS x FROM knowledge_reflections WHERE run_id = ?", [runId]) !== undefined;
    },
    markReflected(runId: string, at: string, proposals: number, skipped?: string): void {
      db.run("INSERT OR REPLACE INTO knowledge_reflections (run_id, at, proposals, skipped) VALUES (?, ?, ?, ?)", [runId, at, proposals, skipped ?? null]);
    },
  };
  return store;
}

export type KnowledgeStore = ReturnType<typeof createStore>;
