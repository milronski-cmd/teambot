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

/**
 * Hybrid search: FTS5 (bm25) plus embedding cosine when an embedding model is available.
 * Score = text match × trust weight (community equals official) × the agent's relevance.
 */
export async function searchKnowledge(ctx: Ctx, query: string, agentId: string | undefined, limit = 20): Promise<KnowledgeItem[]> {
  const q = query.trim();
  if (!q) {
    return ctx.store
      .allItems(Math.max(limit * 5, 200))
      .map((s) => s.item)
      .filter((it) => visibleTo(ctx, it, agentId))
      .slice(0, limit);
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

  const queryEmbedding = (await ctx.embed([q]))?.[0];
  const byId = new Map<string, StoredItem>();
  if (queryEmbedding) for (const s of ctx.store.allItems()) byId.set(s.item.id, s);
  for (const id of fts.keys()) {
    if (byId.has(id)) continue;
    const s = ctx.store.item(id);
    if (s) byId.set(id, s);
  }
  const candidates = [...byId.values()];

  const scored: { item: KnowledgeItem; score: number }[] = [];
  for (const s of candidates) {
    if (!visibleTo(ctx, s.item, agentId)) continue;
    const lex = lexical(s.item.id);
    const semRaw = queryEmbedding && s.embedding && s.embedding.length === queryEmbedding.length ? cosine(queryEmbedding, s.embedding) : 0;
    const sem = semRaw >= MIN_SEMANTIC ? semRaw : 0;
    const base = queryEmbedding ? 0.55 * lex + 0.45 * sem : lex;
    if (base <= 0) continue;
    const rel = agentId ? s.item.relevance[agentId] : undefined;
    const score = base * trustWeight(s.item) * (rel === undefined ? 1 : 0.25 + 0.75 * rel);
    scored.push({ item: s.item, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || b.item.fetchedAt.localeCompare(a.item.fetchedAt))
    .slice(0, limit)
    .map((s) => s.item);
}
