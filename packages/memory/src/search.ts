import { MemorySearch, type MemoryHit, type MemoryKind } from "@teambot/contracts";
import type { z } from "zod";
import type { MemoryCore } from "./core.ts";
import type { Filter, StoredItem } from "./repo.ts";
import { estimateTokens, ftsQuery, ftsTerm, jaccard, keywords, normalizeText, weightedCoverage } from "./text.ts";
import { cosine, fromBlob } from "./vectors.ts";

export interface SearchOptions {
  /** Agent visibility (global + own private + own team). Derived from q.agentId (team from the registry) when absent. */
  visibleTo?: { agentId: string; teamId?: string | undefined } | undefined;
  /** Leave out items flagged as injection. Default: true when searching as an agent, false for the person. */
  excludeUntrusted?: boolean;
  excludeIds?: Set<string>;
  /** Text a hit takes in the prompt; used to count tokens against q.maxTokens. */
  format?: (hit: MemoryHit) => string;
  /** Count returned hits as used (feeds promotion and fading in dream()). */
  countUse?: boolean;
}

const KIND_WEIGHT: Partial<Record<MemoryKind, number>> = { lesson: 1.15, profile: 1.05, core: 1.05, episode: 0.95, knowledge: 0.9 };
const DAY_MS = 86_400_000;
/** Longest a search waits for memories written moments ago to get their vectors (they are found by keywords anyway). */
const PENDING_EMBED_WAIT_MS = 3_000;

export const defaultHitText = (h: MemoryHit): string => (h.item.title ? `${h.item.title}: ${h.item.content}` : h.item.content);

interface Candidate {
  stored: StoredItem;
  kw: number;
  sem: number;
  entity: number;
  score: number;
  why: MemoryHit["why"];
}

/**
 * Hybrid recall: FTS5 keywords + embedding similarity (multilingual through ModelGateway.embed), fused with
 * confidence, recency, kind weight and query-term coverage, expanded through entities (an item about a site
 * also brings its keywords and earlier actions), de-duplicated and cut to the token budget.
 */
export async function hybridSearch(core: MemoryCore, input: z.input<typeof MemorySearch>, opts: SearchOptions = {}): Promise<MemoryHit[]> {
  const q = MemorySearch.parse(input);
  const now = core.iso();
  const nowMs = core.clock().getTime();
  let visibleTo = opts.visibleTo;
  if (!visibleTo && q.agentId) visibleTo = { agentId: q.agentId, teamId: core.agents?.get(q.agentId)?.teamId };
  const excludeUntrusted = opts.excludeUntrusted ?? visibleTo !== undefined;
  const filter: Filter = { now, kinds: q.kinds, includeExpired: q.includeExpired, visibleTo, scope: q.scope, excludeUntrusted };
  if (!q.kinds || q.kinds.some((k) => k === "core" || k === "profile")) core.syncAll();

  const query = q.query.trim();
  const format = opts.format ?? defaultHitText;
  if (!query) return finish(core, browse(core, filter, q.limit), q, format, opts);
  const [vec] = await Promise.all([core.embedQuery(query, "query"), withTimeout(core.flush(), Math.min(core.limits.embedTimeoutMs, PENDING_EMBED_WAIT_MS))]);

  const pool = Math.max(q.limit * 4, 40);
  const cands = new Map<number, { kw: number; sem: number }>();
  const match = ftsQuery(query);
  const kwRank = new Map<number, number>();
  if (match) {
    const rows = core.repo.keyword(match, filter, pool);
    const best = rows[0]?.bm25 ?? 0;
    const worst = rows[rows.length - 1]?.bm25 ?? 0;
    for (const r of rows) {
      kwRank.set(r.rid, worst === best ? 1 : (worst - r.bm25) / (worst - best));
      cands.set(r.rid, { kw: 0, sem: 0 });
    }
  }
  if (vec) {
    for (const r of nearest(core, vec, filter, pool)) {
      if (r.sim < core.limits.semanticMinScore) continue;
      const c = cands.get(r.rid) ?? { kw: 0, sem: 0 };
      c.sem = r.sim;
      cands.set(r.rid, c);
    }
  }

  const items = core.repo.byRids([...cands.keys()]);
  const terms = idfTerms(core, query);
  const scored: Candidate[] = [];
  for (const [rid, c] of cands) {
    const stored = items.get(rid);
    if (!stored || opts.excludeIds?.has(stored.item.id)) continue;
    const rank = kwRank.get(rid);
    const it = stored.item;
    if (rank !== undefined) c.kw = 0.85 * weightedCoverage(terms, [it.title ?? "", it.content, ...it.tags, ...core.entityNames(it.entityIds)].join(" ")) + 0.15 * rank;
    const base = vec ? 0.5 * c.kw + 0.5 * c.sem : c.kw;
    const score = base * factors(core, stored, nowMs);
    if (score <= 0) continue;
    scored.push({ stored, kw: c.kw, sem: c.sem, entity: 0, score, why: c.kw >= c.sem ? "keyword" : "semantic" });
  }
  scored.sort((a, b) => b.score - a.score);

  const expanded = expandEntities(core, query, scored, filter, q.limit, nowMs, opts.excludeIds);
  const all = [...scored, ...expanded].sort((a, b) => b.score - a.score);
  return finish(core, dedupe(all), q, format, opts);
}

/** Query keywords with BM25-style IDF: a match on a word most memories share counts for little. */
function idfTerms(core: MemoryCore, query: string): { term: string; idf: number }[] {
  const n = core.repo.docCount();
  return keywords(query)
    .slice(0, 24)
    .map((term) => {
      const df = core.repo.docFreq(ftsTerm(term));
      return { term, idf: Math.log(1 + (n - df + 0.5) / (df + 0.5)) };
    });
}

/** Search never waits long for embeddings: items not embedded yet are still found by keywords. */
async function withTimeout(p: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
  clearTimeout(timer);
}

function factors(core: MemoryCore, s: StoredItem, nowMs: number): number {
  const it = s.item;
  const ageDays = Math.max(0, (nowMs - Date.parse(it.validFrom ?? it.updatedAt)) / DAY_MS);
  const recency = 0.5 ** (ageDays / core.limits.recencyHalfLifeDays);
  let f = (0.85 + 0.15 * recency) * (0.6 + 0.4 * it.confidence) * (KIND_WEIGHT[it.kind] ?? 1);
  if (it.pinned) f *= 1.2;
  if (it.validUntil || it.supersededBy) f *= 0.7;
  return f;
}

/**
 * Nearest stored vectors made by the same model as the query vector (vectors of another model are never compared):
 * sqlite-vec in SQL when loaded, else cosine in JS.
 */
export function nearest(core: MemoryCore, q: { vec: number[]; model: string }, filter: Filter, limit: number): { rid: number; sim: number }[] {
  if (core.vectorBackend === "sqlite-vec") return core.repo.vectorNearestSql(filter, q.model, q.vec, limit);
  return core.repo
    .vectorRows(filter, q.model, q.vec.length)
    .map((r) => ({ rid: r.rid, sim: cosine(q.vec, fromBlob(r.vec)) }))
    .sort((a, b) => b.sim - a.sim)
    .slice(0, limit);
}

function expandEntities(core: MemoryCore, query: string, hits: Candidate[], filter: Filter, limit: number, nowMs: number, exclude?: Set<string>): Candidate[] {
  const seeds = new Map<string, number>();
  const seed = (id: string, s: number) => seeds.set(id, Math.max(seeds.get(id) ?? 0, s));
  const { mentioned, related } = core.entitiesIn(query);
  const top = hits[0]?.score ?? 1;
  for (const id of mentioned) seed(id, 0.5 * top);
  for (const id of related) seed(id, 0.3 * top);
  for (const h of hits.slice(0, 3)) for (const id of h.stored.item.entityIds) seed(id, h.score * 0.6);
  if (seeds.size === 0) return [];
  const have = new Set(hits.map((h) => h.stored.rid));
  const best = new Map<number, number>();
  for (const r of core.repo.itemsForEntities([...seeds.keys()], filter, Math.max(limit * 4, 40))) {
    if (have.has(r.rid)) continue;
    best.set(r.rid, Math.max(best.get(r.rid) ?? 0, seeds.get(r.entityId) ?? 0));
  }
  const items = core.repo.byRids([...best.keys()]);
  const out: Candidate[] = [];
  for (const [rid, s] of best) {
    const stored = items.get(rid);
    if (!stored || exclude?.has(stored.item.id)) continue;
    out.push({ stored, kw: 0, sem: 0, entity: s, score: s * factors(core, stored, nowMs), why: "entity" });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, Math.ceil(limit / 2));
}

function dedupe(cands: Candidate[]): Candidate[] {
  const kept: Candidate[] = [];
  const seen: { norm: string; words: string[] }[] = [];
  for (const c of cands) {
    const norm = normalizeText(c.stored.item.content);
    const w = keywords(c.stored.item.content);
    if (seen.some((s) => s.norm === norm || (w.length >= 4 && jaccard(s.words, w) >= 0.9))) continue;
    seen.push({ norm, words: w });
    kept.push(c);
  }
  return kept;
}

/** Empty query: the most recent items first. */
function browse(core: MemoryCore, filter: Filter, limit: number): Candidate[] {
  return core.repo.list(filter, "i.updated_at DESC, i.rid DESC", limit).map((stored) => ({
    stored,
    kw: 0,
    sem: 0,
    entity: 0,
    score: stored.item.pinned ? 1 : 0.5,
    why: stored.item.pinned ? "pinned" : "recent",
  }));
}

function finish(core: MemoryCore, cands: Candidate[], q: MemorySearch, format: (h: MemoryHit) => string, opts: SearchOptions): MemoryHit[] {
  const out: MemoryHit[] = [];
  let tokens = 0;
  for (const c of cands) {
    if (out.length >= q.limit) break;
    const hit: MemoryHit = { item: c.stored.item, score: Math.round(c.score * 1000) / 1000, why: c.why };
    const t = estimateTokens(format(hit)) + 1;
    if (q.maxTokens !== undefined && tokens + t > q.maxTokens) continue;
    tokens += t;
    out.push(hit);
  }
  if (opts.countUse && out.length > 0) {
    const ids = new Set(out.map((h) => h.item.id));
    core.repo.bumpUse(
      cands.filter((c) => ids.has(c.stored.item.id)).map((c) => c.stored.rid),
      core.iso(),
    );
  }
  return out;
}

