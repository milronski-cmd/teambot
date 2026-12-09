import type { ModelGateway } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { sha256 } from "./frontmatter.ts";

export interface RankDoc {
  id: string;
  text: string;
}

export interface RankResult {
  skillId: string;
  score: number;
}

export interface RankOutcome {
  results: RankResult[];
  mode: "embedding" | "lexical";
}

/** Splits text on paragraph boundaries into chunks of roughly `size` characters. */
export function chunkText(text: string, size: number): string[] {
  const paras = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks: string[] = [];
  let cur = "";
  for (const p of paras) {
    if (cur && cur.length + p.length + 2 > size) {
      chunks.push(cur);
      cur = "";
    }
    if (p.length > size) {
      for (let i = 0; i < p.length; i += size) chunks.push(p.slice(i, i + size));
      continue;
    }
    cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur) chunks.push(cur);
  return chunks.length ? chunks : [text.slice(0, size)];
}

export function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

const tokens = (s: string): string[] => (s.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);

/** TF-IDF cosine. Only used when no embedding model is reachable; it cannot match across languages. */
export function lexicalRank(query: string, docs: RankDoc[]): RankResult[] {
  const docTokens = docs.map((d) => tokens(d.text));
  const df = new Map<string, number>();
  for (const ts of docTokens) for (const t of new Set(ts)) df.set(t, (df.get(t) ?? 0) + 1);
  const idf = (t: string) => Math.log(1 + docs.length / (1 + (df.get(t) ?? 0)));
  const vec = (ts: string[]) => {
    const tf = new Map<string, number>();
    for (const t of ts) tf.set(t, (tf.get(t) ?? 0) + 1);
    const v = new Map<string, number>();
    for (const [t, n] of tf) v.set(t, (1 + Math.log(n)) * idf(t));
    return v;
  };
  const q = vec(tokens(query));
  const qn = Math.sqrt([...q.values()].reduce((s, x) => s + x * x, 0));
  return docs.map((d, i) => {
    const v = vec(docTokens[i] ?? []);
    let dot = 0;
    for (const [t, w] of q) dot += w * (v.get(t) ?? 0);
    const vn = Math.sqrt([...v.values()].reduce((s, x) => s + x * x, 0));
    return { skillId: d.id, score: qn && vn ? dot / (qn * vn) : 0 };
  });
}

/** Vectors of several documents' chunks, all from one embedding model. */
export interface PassageVectors {
  model: string;
  vectors: Map<string, number[][]>;
}

/**
 * Embedding search over the full skill text: every skill is split into chunks, chunk vectors are cached
 * in SQLite by text hash + model, and a skill scores the best cosine of any of its chunks. Queries are embedded
 * with kind "query" and chunks with kind "passage"; only vectors of the same model are ever compared.
 */
export class EmbeddingRouter {
  private db: Db;
  private models: ModelGateway | undefined;
  private chunkChars: number;
  private queryCache = new Map<string, { model: string; vector: number[] }>();

  constructor(db: Db, models: ModelGateway | undefined, chunkChars: number) {
    this.db = db;
    this.models = models;
    this.chunkChars = chunkChars;
  }

  async rank(query: string, docs: RankDoc[]): Promise<RankOutcome> {
    if (!docs.length) return { results: [], mode: this.models ? "embedding" : "lexical" };
    if (this.models) {
      try {
        return { results: await this.embeddingRank(this.models, query, docs), mode: "embedding" };
      } catch {
        // Fall through: an unreachable embedding model must not block task starts.
      }
    }
    return { results: lexicalRank(query, docs), mode: "lexical" };
  }

  /** Chunk vectors of several documents from one model (cached). Used for duplicate detection. */
  async passageVectors(docs: RankDoc[]): Promise<PassageVectors> {
    if (!this.models) throw new Error("no embedding model");
    let hint = "";
    try {
      hint = await this.models.resolve("embedding");
    } catch {
      // No routing answer: nothing cached can be trusted to match, so every chunk is embedded.
    }
    return this.ensureVectors(this.models, docs, hint);
  }

  private async queryVector(models: ModelGateway, query: string, fresh: boolean): Promise<{ model: string; vector: number[] }> {
    const hit = fresh ? undefined : this.queryCache.get(query);
    if (hit) return hit;
    const res = await models.embed([query], { kind: "query" });
    const vector = res.vectors[0];
    if (!vector) throw new Error("no query embedding");
    const out = { model: res.model, vector };
    if (this.queryCache.size > 500) this.queryCache.clear();
    this.queryCache.set(query, out);
    return out;
  }

  /**
   * Cached vectors under `model`, the rest embedded. When the provider answers with another model than the hint,
   * every chunk is taken from (or embedded with) that model instead, so the returned vectors are never mixed.
   */
  private async ensureVectors(models: ModelGateway, docs: RankDoc[], hint: string): Promise<PassageVectors> {
    const plan = docs.map((d) => ({ id: d.id, hash: sha256(d.text), chunks: chunkText(d.text, this.chunkChars) }));
    const lookup = (model: string) => {
      const out = new Map<string, (number[] | undefined)[]>();
      for (const p of plan) {
        const vecs: (number[] | undefined)[] = p.chunks.map(() => undefined);
        if (model) {
          for (const r of this.db.all<{ chunk: number; vector: string }>("SELECT chunk, vector FROM skill_embeddings WHERE text_hash = ? AND model = ?", [p.hash, model])) {
            if (r.chunk < vecs.length) vecs[r.chunk] = JSON.parse(r.vector) as number[];
          }
        }
        out.set(p.id, vecs);
      }
      return out;
    };
    const fill = async (model: string, found: Map<string, (number[] | undefined)[]>): Promise<string> => {
      const missing: { id: string; hash: string; index: number; text: string }[] = [];
      for (const p of plan) found.get(p.id)!.forEach((v, i) => !v && missing.push({ id: p.id, hash: p.hash, index: i, text: p.chunks[i] ?? "" }));
      let used = model;
      for (let i = 0; i < missing.length; i += 64) {
        const batch = missing.slice(i, i + 64);
        const res = await models.embed(batch.map((m) => m.text), { kind: "passage" });
        if (res.vectors.length !== batch.length) throw new Error("embedding count mismatch");
        if (used && res.model !== used) return res.model;
        used = res.model;
        batch.forEach((m, j) => {
          found.get(m.id)![m.index] = res.vectors[j];
          this.db.run("INSERT OR REPLACE INTO skill_embeddings (text_hash, model, chunk, vector) VALUES (?, ?, ?, ?)", [m.hash, used, m.index, JSON.stringify(res.vectors[j])]);
        });
      }
      return used;
    };
    let found = lookup(hint);
    let model = await fill(hint, found);
    if (model !== hint) {
      found = lookup(model);
      const again = await fill(model, found);
      if (again !== model) throw new Error("embedding model changed during the request");
    }
    const vectors = new Map<string, number[][]>();
    for (const [id, vecs] of found) vectors.set(id, vecs.filter((v): v is number[] => Array.isArray(v)));
    return { model, vectors };
  }

  private async embeddingRank(models: ModelGateway, query: string, docs: RankDoc[]): Promise<RankResult[]> {
    let q = await this.queryVector(models, query, false);
    const passages = await this.ensureVectors(models, docs, q.model);
    if (passages.model !== q.model) {
      q = await this.queryVector(models, query, true);
      if (q.model !== passages.model) throw new Error("embedding model changed during the request");
    }
    const qv = q.vector;
    return docs.map((d) => ({ skillId: d.id, score: Math.max(0, ...(passages.vectors.get(d.id) ?? []).map((v) => cosine(qv, v))) }));
  }
}
