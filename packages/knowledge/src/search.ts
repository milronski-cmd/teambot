import type { KnowledgeItem } from "@teambot/contracts";
import type { Ctx } from "./context.ts";
import type { StoredItem } from "./store.ts";
import { cosine, tokens } from "./text.ts";
import { trustWeight } from "./trust.ts";

const MIN_SEMANTIC = 0.35;

/** Items with no relevance map are general knowledge; otherwise the agent must have scored above the threshold. */
function visibleTo(ctx: Ctx, item: KnowledgeItem, agentId: string | undefined): boolean {
  if (!agentId || Object.keys(item.relevance).length === 0) return true;
  return (item.relevance[agentId] ?? 0) >= ctx.limits.relevanceThreshold;
}

export interface SearchHit {
  stored: StoredItem;
  score: number;
}

/**
 * Hybrid search: FTS5 (bm25) plus embedding cosine when an embedding model is available. Only vectors of the model
 * that embedded the query are compared, at most `searchVectorCandidates` of the newest; full-text hits are always
 * candidates. Score = text match × trust weight (community equals official, disputes lower it) × the agent's relevance.
 */
export async function searchHits(ctx: Ctx, query: string, agentId: string | undefined, limit = 20): Promise<SearchHit[]> {
  const q = query.trim();
  if (!q) {
    return ctx.store
      .latestItems(Math.max(limit * 5, 200))
      .filter((s) => visibleTo(ctx, s.item, agentId))
      .slice(0, limit)
      .map((stored) => ({ stored, score: 0 }));
  }

  const terms = [...new Set(tokens(q))];
  const match = terms.map((t) => `"${t.replaceAll('"', '""')}"*`).join(" OR ");
  const fts = match ? ctx.store.fullText(match) : new Map<string, number>();
  const best = Math.max(0, ...[...fts.values()].map((r) => -r));
  const lexical = (id: string) => {
    const r = fts.get(id);
    if (r === undefined) return 0;
    return best > 0 ? Math.max(0, -r) / best : 1;
  };

  const queryEmb = await ctx.embed([q], "query");
  const queryVector = queryEmb?.vectors[0];
  const semantic = new Map<string, number>();
  if (queryEmb && queryVector) {
    const scored: { id: string; s: number }[] = [];
    for (const v of ctx.store.vectors(queryEmb.model, ctx.limits.searchVectorCandidates)) {
      if (v.embedding.length !== queryVector.length) continue;
      const s = cosine(queryVector, v.embedding);
      if (s >= MIN_SEMANTIC) scored.push({ id: v.id, s });
    }
    scored.sort((a, b) => b.s - a.s);
    for (const { id, s } of scored.slice(0, Math.max(limit * 10, 100))) semantic.set(id, s);
  }

  const ids = [...new Set([...fts.keys(), ...semantic.keys()])];
  const hits: SearchHit[] = [];
  for (const stored of ctx.store.items(ids)) {
    if (!visibleTo(ctx, stored.item, agentId)) continue;
    const lex = lexical(stored.item.id);
    const sem = semantic.get(stored.item.id) ?? 0;
    const base = queryVector ? 0.55 * lex + 0.45 * sem : lex;
    if (base <= 0) continue;
    const rel = agentId ? stored.item.relevance[agentId] : undefined;
    hits.push({ stored, score: base * trustWeight(stored.item, stored.disputes.length) * (rel === undefined ? 1 : 0.25 + 0.75 * rel) });
  }
  return hits.sort((a, b) => b.score - a.score || b.stored.item.fetchedAt.localeCompare(a.stored.item.fetchedAt)).slice(0, limit);
}

export async function searchKnowledge(ctx: Ctx, query: string, agentId: string | undefined, limit = 20): Promise<KnowledgeItem[]> {
  return (await searchHits(ctx, query, agentId, limit)).map((h) => h.stored.item);
}
