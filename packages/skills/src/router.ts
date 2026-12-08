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

/**
 * Embedding search over the full skill text: every skill is split into chunks, chunk vectors are cached
 * in SQLite by text hash + model, and a skill scores the best cosine of any of its chunks.
 */
export class EmbeddingRouter {
  private db: Db;
  private models: ModelGateway | undefined;
  private chunkChars: number;
  private queryCache = new Map<string, number[]>();
  private modelKey: string | undefined;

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

  /** Vectors of a document's chunks (cached). Exposed for duplicate detection. */
  async vectors(doc: RankDoc): Promise<number[][]> {
    if (!this.models) throw new Error("no embedding model");
    const map = await this.ensureVectors(this.models, [doc]);
    return map.get(doc.id) ?? [];
  }

  private async model(models: ModelGateway): Promise<string> {
    if (this.modelKey) return this.modelKey;
    try {
      this.modelKey = await models.resolve("embedding");
      return this.modelKey;
    } catch {
      // Not cached: once the provider is up, vectors must be keyed by the real model.
      return "default";
    }
  }

  private async ensureVectors(models: ModelGateway, docs: RankDoc[]): Promise<Map<string, number[][]>> {
    const model = await this.model(models);
    const out = new Map<string, number[][]>();
    const missing: { docId: string; hash: string; index: number; text: string }[] = [];
    const plan = docs.map((d) => {
      const chunks = chunkText(d.text, this.chunkChars);
      const hash = sha256(d.text);
      const rows = this.db.all<{ chunk: number; vector: string }>("SELECT chunk, vector FROM skill_embeddings WHERE text_hash = ? AND model = ? ORDER BY chunk", [hash, model]);
      const vecs: (number[] | undefined)[] = chunks.map(() => undefined);
      for (const r of rows) if (r.chunk < vecs.length) vecs[r.chunk] = JSON.parse(r.vector) as number[];
      vecs.forEach((v, i) => {
        if (!v) missing.push({ docId: d.id, hash, index: i, text: chunks[i] ?? "" });
      });
      return { id: d.id, vecs };
    });
    for (let i = 0; i < missing.length; i += 64) {
      const batch = missing.slice(i, i + 64);
      const vectors = await models.embed(batch.map((m) => m.text));
      batch.forEach((m, j) => {
        const v = vectors[j];
        if (!v) throw new Error("embedding count mismatch");
        const p = plan.find((x) => x.id === m.docId);
        if (p) p.vecs[m.index] = v;
        this.db.run("INSERT OR REPLACE INTO skill_embeddings (text_hash, model, chunk, vector) VALUES (?, ?, ?, ?)", [m.hash, model, m.index, JSON.stringify(v)]);
      });
    }
    for (const p of plan) out.set(p.id, p.vecs.filter((v): v is number[] => Array.isArray(v)));
    return out;
  }

  private async embeddingRank(models: ModelGateway, query: string, docs: RankDoc[]): Promise<RankResult[]> {
    const vectors = await this.ensureVectors(models, docs);
    let q = this.queryCache.get(query);
    if (!q) {
      const [v] = await models.embed([query]);
      if (!v) throw new Error("no query embedding");
      q = v;
      if (this.queryCache.size > 500) this.queryCache.clear();
      this.queryCache.set(query, q);
    }
    const qv = q;
    return docs.map((d) => ({ skillId: d.id, score: Math.max(0, ...(vectors.get(d.id) ?? []).map((v) => cosine(qv, v))) }));
  }
}
