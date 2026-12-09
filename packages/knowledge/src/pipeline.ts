import { z } from "zod";
import { newId, type AgentDefinition, type KnowledgeItem, type Trust, type Watcher } from "@teambot/contracts";
import type { Ctx, ModelVectors } from "./context.ts";
import { githubToken } from "./credentials.ts";
import { generateJson } from "./model.ts";
import { adapters } from "./sources.ts";
import type { Dispute, StoredItem } from "./store.ts";
import { clip, contentHash, cosine, hostOf, jaccard, siteOf, urlKey } from "./text.ts";
import { applyConfirmation, applyContradiction, initialTrust, sourceTrust } from "./trust.ts";
import type { RawEntry } from "./types.ts";
import { t } from "./i18n.ts";

const RelevanceOut = z.object({
  results: z.array(z.object({ i: z.number().int(), agentId: z.string(), score: z.number() })),
});
const SummaryOut = z.object({ items: z.array(z.object({ i: z.number().int(), summary: z.string() })) });
const Relation = z.enum(["confirms", "contradicts", "unrelated"]);
const RelationOut = z.object({ pairs: z.array(z.object({ p: z.number().int(), relation: Relation })) });
const RelationAccept = z.object({ pairs: z.array(z.unknown()).prefault([]) });
type Relation = z.infer<typeof Relation>;

const MAX_AGENTS = 12;
const CONFIRM_WINDOW_DAYS = 90;
const SEEN_RETENTION_DAYS = 365;

interface Fresh {
  entry: RawEntry;
  hash: string;
}

/**
 * Agents whose interests decide relevance: the watcher's agents, or every enabled agent when it names none. Disabled
 * agents are left out. Throws when the watcher names only agents that no longer exist (a configuration error).
 */
export function relevanceAgents(ctx: Ctx, w: Watcher): AgentDefinition[] {
  const registry = ctx.deps.agents;
  if (!registry) return [];
  if (w.agentIds.length === 0) return registry.list().filter((a) => a.enabled).slice(0, MAX_AGENTS);
  const named = w.agentIds.map((id) => ctx.agent(id)).filter((a): a is AgentDefinition => a !== undefined);
  if (named.length === 0) throw new Error(`Watcher ${w.id} names agents that do not exist (${w.agentIds.join(", ")}); assign existing agents or remove it`);
  return named.filter((a) => a.enabled);
}

function profile(a: AgentDefinition) {
  return { id: a.id, name: a.name, role: a.role, description: clip(a.description || a.instructions, 600) };
}

async function scoreRelevance(ctx: Ctx, w: Watcher, fresh: Fresh[], agents: AgentDefinition[], signal?: AbortSignal): Promise<Record<string, number>[]> {
  const out: Record<string, number>[] = fresh.map(() => ({}));
  const agentIds = new Set(agents.map((a) => a.id));
  const system = ctx.prompt("relevance");
  for (let start = 0; start < fresh.length; start += ctx.limits.relevanceBatch) {
    const batch = fresh.slice(start, start + ctx.limits.relevanceBatch);
    const res = await generateJson(ctx.deps.models, {
      role: ctx.role("relevance"),
      name: "knowledge_relevance",
      system,
      input: {
        watcher: { kind: w.kind, target: w.target, focus: w.query ?? null },
        agents: agents.map(profile),
        entries: batch.map((f, j) => ({ i: start + j, title: f.entry.title, site: hostOf(f.entry.url), text: clip(f.entry.content, 700) })),
      },
      schema: RelevanceOut,
      ...(signal ? { signal } : {}),
    });
    for (const r of res.results) {
      const row = out[r.i];
      if (!row || r.i < start || r.i >= start + batch.length || !agentIds.has(r.agentId)) continue;
      row[r.agentId] = Math.max(0, Math.min(1, r.score));
    }
  }
  return out;
}

async function summarize(ctx: Ctx, fresh: Fresh[], language: string, signal?: AbortSignal): Promise<string[]> {
  const out: string[] = fresh.map(() => "");
  const system = ctx.prompt("summarize", { language: language === "nl" ? "Dutch" : "English" });
  const size = 8;
  for (let start = 0; start < fresh.length; start += size) {
    const batch = fresh.slice(start, start + size);
    const res = await generateJson(ctx.deps.models, {
      role: ctx.role("summary"),
      name: "knowledge_summaries",
      system,
      input: {
        entries: batch.map((f, j) => ({ i: start + j, title: f.entry.title, source: f.entry.sourceKind, site: hostOf(f.entry.url), text: clip(f.entry.content, 3000) })),
      },
      schema: SummaryOut,
      ...(signal ? { signal } : {}),
    });
    for (const s of res.items) if (s.i >= start && s.i < start + batch.length && s.summary.trim()) out[s.i] = clip(s.summary.trim(), 1200);
  }
  return out.map((s, i) => s || clip(fresh[i]?.entry.content || fresh[i]?.entry.title || "", 400));
}

interface Pair {
  fresh: KnowledgeItem;
  existing: KnowledgeItem;
}

/** Whether b independently confirms, contradicts or is unrelated to a. Malformed entries and unknown indexes count as unrelated. */
async function classifyPairs(ctx: Ctx, pairs: Pair[], signal?: AbortSignal): Promise<Relation[]> {
  const out: Relation[] = pairs.map(() => "unrelated");
  if (pairs.length === 0) return out;
  const system = ctx.prompt("confirm");
  const size = 10;
  for (let start = 0; start < pairs.length; start += size) {
    const batch = pairs.slice(start, start + size);
    const res = await generateJson(ctx.deps.models, {
      role: ctx.role("confirm"),
      name: "knowledge_confirmations",
      system,
      input: {
        pairs: batch.map((p, j) => ({
          p: start + j,
          a: { title: p.existing.title, summary: p.existing.summary, site: hostOf(p.existing.url) },
          b: { title: p.fresh.title, summary: p.fresh.summary, site: hostOf(p.fresh.url) },
        })),
      },
      schema: RelationOut,
      accept: RelationAccept,
      ...(signal ? { signal } : {}),
    });
    for (const raw of res.pairs) {
      const r = RelationOut.shape.pairs.element.safeParse(raw);
      if (r.success && r.data.p >= start && r.data.p < start + batch.length) out[r.data.p] = r.data.relation;
    }
  }
  return out;
}

function similarity(ctx: Ctx, a: { item: KnowledgeItem; embedding?: ArrayLike<number>; model?: string }, b: StoredItem): number {
  if (a.embedding && a.model && b.embedding && b.embeddingModel === a.model && a.embedding.length === b.embedding.length) {
    const s = cosine(a.embedding, b.embedding);
    return s >= ctx.limits.similarityThreshold ? s : 0;
  }
  const s = jaccard(`${a.item.title} ${a.item.summary}`, `${b.item.title} ${b.item.summary}`);
  return s >= ctx.limits.lexicalThreshold ? s : 0;
}

/** Agents a new item matters to: those that scored it relevant, else the watcher's agents. */
function interestedAgents(ctx: Ctx, item: KnowledgeItem, fallback: string[]): string[] {
  const scored = Object.entries(item.relevance)
    .filter(([, s]) => s >= ctx.limits.relevanceThreshold)
    .map(([id]) => id);
  return scored.length > 0 ? scored : fallback;
}

/** Items embedded by an older model (or never) get a vector of the current model, a batch per run. */
async function reembedStale(ctx: Ctx, model: string): Promise<void> {
  const stale = ctx.store.staleEmbeddings(model, ctx.limits.reembedPerRun);
  if (stale.length === 0) return;
  const out = await ctx.embed(
    stale.map((s) => s.text),
    "passage",
  );
  if (!out || out.model !== model) return;
  ctx.deps.db.tx(() => stale.forEach((s, i) => out.vectors[i] && ctx.store.setEmbedding(s.id, out.vectors[i]!, out.model)));
}

/**
 * fetch -> dedupe (content hash, URL, seen keys) -> relevance per agent (batched) -> summary with source
 * -> starting trust -> independent confirmations and contradictions (similar item on another site, checked by the
 * model) -> store -> knowledge.added. Entries nobody finds relevant are remembered as seen and not stored.
 */
export async function runWatcherPipeline(ctx: Ctx, w: Watcher, signal?: AbortSignal): Promise<KnowledgeItem[]> {
  const { store, limits } = ctx;
  const source = await adapters[w.kind](w, {
    http: ctx.http,
    now: ctx.now,
    githubToken: () => githubToken(ctx),
    redditToken: () => ctx.redditToken(signal),
    snapshot: store.snapshot,
    ...(signal ? { signal } : {}),
  });
  for (const warning of source.warnings ?? []) ctx.warn(t(ctx.personLanguage(), "warn.watcherNote", { id: w.id, kind: w.kind, target: w.target, warning }));
  const nowIso = ctx.nowIso();

  const entries = [...source.entries].sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
  const fresh: Fresh[] = [];
  const batchKeys = new Set<string>();
  const keysOf = (f: Fresh) => [`h:${f.hash}`, `k:${f.entry.key}`, ...(f.entry.sameUrlMayChange ? [] : [`u:${urlKey(f.entry.url)}`])];
  for (const entry of entries) {
    if (!entry.title.trim() && !entry.content.trim()) continue;
    const f = { entry, hash: contentHash(entry.title, entry.content) };
    const keys = keysOf(f);
    if (keys.some((k) => batchKeys.has(k) || store.seen(k))) continue;
    if (store.hasHash(f.hash) || (!entry.sameUrlMayChange && store.hasUrl(entry.url))) continue;
    keys.forEach((k) => batchKeys.add(k));
    fresh.push(f);
    if (fresh.length >= limits.maxEntriesPerRun) break;
  }

  const finish = (items: KnowledgeItem[], seen: { fresh: Fresh; verdict: string }[]) => {
    ctx.deps.db.tx(() => {
      for (const s of seen) store.markSeen(keysOf(s.fresh), w.id, s.verdict, nowIso);
      const current = store.watcher(w.id);
      if (current) {
        // A watcher removed or re-targeted during this run must not get a snapshot of what this run fetched.
        if (current.kind === w.kind && current.target === w.target) source.commit?.();
        store.putWatcher({ ...current, lastRunAt: nowIso });
      }
      store.pruneSeen(new Date(ctx.now().getTime() - SEEN_RETENTION_DAYS * 86_400_000).toISOString());
    });
    return items;
  };

  if (fresh.length === 0) return finish([], []);

  const agents = relevanceAgents(ctx, w);
  // Every agent it could matter to is disabled (or there is none): no model call, nothing stored or marked seen, so
  // the newest entries are still considered once an agent is enabled again.
  if (ctx.deps.agents && agents.length === 0) return finish([], []);
  const relevance: Record<string, number>[] = agents.length > 0 ? await scoreRelevance(ctx, w, fresh, agents, signal) : fresh.map(() => ({}));
  const keepIdx = fresh.map((_, i) => agents.length === 0 || Object.values(relevance[i] ?? {}).some((s) => s >= limits.relevanceThreshold));
  const kept = fresh.filter((_, i) => keepIdx[i]);
  const keptRelevance = relevance.filter((_, i) => keepIdx[i]);
  const seenVerdicts = fresh.map((f, i) => ({ fresh: f, verdict: keepIdx[i] ? "kept" : "irrelevant" }));
  if (kept.length === 0) return finish([], seenVerdicts);

  const interested = agents.filter((a) => keptRelevance.some((r) => (r[a.id] ?? 0) >= limits.relevanceThreshold));
  const summaries = await summarize(ctx, kept, ctx.language(interested), signal);
  const officialHosts = ctx.deps.officialHosts ?? [];
  let items: KnowledgeItem[] = kept.map((f, i) => {
    const trust = initialTrust(f.entry.sourceKind, f.entry.url, officialHosts, f.entry.trust, w.trust);
    const item: KnowledgeItem = {
      id: newId("kno"),
      url: f.entry.url,
      title: clip(f.entry.title || f.entry.url, 300),
      summary: summaries[i] ?? "",
      sourceKind: f.entry.sourceKind,
      trust,
      sourceTrust: trust,
      confirmations: [],
      relevance: keptRelevance[i] ?? {},
      fetchedAt: nowIso,
      contentHash: f.hash,
    };
    if (f.entry.publishedAt) item.publishedAt = f.entry.publishedAt;
    return item;
  });

  const emb: ModelVectors | undefined = await ctx.embed(
    items.map((it) => `${it.title}\n${it.summary}`),
    "passage",
  );
  const existing = store.recentItems(new Date(ctx.now().getTime() - CONFIRM_WINDOW_DAYS * 86_400_000).toISOString());
  const pairs: Pair[] = [];
  items.forEach((item, i) => {
    const vector = emb?.vectors[i];
    const probe = vector && emb ? { item, embedding: vector, model: emb.model } : { item };
    existing
      .filter((x) => siteOf(x.item.url) !== siteOf(item.url))
      .map((x) => ({ x, s: similarity(ctx, probe, x) }))
      .filter((c) => c.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 3)
      .forEach((c) => pairs.push({ fresh: item, existing: c.x.item }));
  });
  const relations = await classifyPairs(ctx, pairs, signal);

  const lend = (it: KnowledgeItem): Trust => sourceTrust(it, officialHosts);
  const updatedFresh = new Map(items.map((it) => [it.id, it]));
  const freshDisputes = new Map<string, Dispute[]>();
  const related = pairs.map((p, i) => ({ ...p, relation: relations[i] ?? "unrelated" })).filter((p) => p.relation !== "unrelated");
  for (const p of related.filter((r) => r.relation === "confirms")) {
    const fr = updatedFresh.get(p.fresh.id) ?? p.fresh;
    const next = applyConfirmation(fr, { url: p.existing.url, trust: lend(p.existing), at: nowIso });
    if (next) updatedFresh.set(fr.id, next);
  }
  for (const p of related.filter((r) => r.relation === "contradicts")) {
    const fr = updatedFresh.get(p.fresh.id) ?? p.fresh;
    const next = applyContradiction(fr, { url: p.existing.url, trust: lend(p.existing) });
    if (next) updatedFresh.set(fr.id, next);
    freshDisputes.set(fr.id, [...(freshDisputes.get(fr.id) ?? []), { url: p.existing.url, trust: lend(p.existing), at: nowIso }]);
  }
  items = items.map((it) => updatedFresh.get(it.id) ?? it);

  // Synchronous from here on: dedupe and existing items are re-read inside the transaction, so a concurrent run
  // (another watcher, a forwarded link) cannot cause a duplicate or a lost confirmation.
  const stored: KnowledgeItem[] = [];
  ctx.deps.db.tx(() => {
    items.forEach((it, i) => {
      if (!kept[i]?.entry.sameUrlMayChange && store.hasUrl(it.url)) return;
      const vector = emb?.vectors[i];
      const saved = store.insertItem(it, w.id, vector && emb ? { vector, model: emb.model } : undefined);
      if (!saved) return;
      stored.push(saved);
      for (const d of freshDisputes.get(it.id) ?? []) store.addDispute(it.id, d);
    });
    const storedIds = new Set(stored.map((it) => it.id));
    for (const p of related) {
      if (!storedIds.has(p.fresh.id)) continue;
      const current = store.item(p.existing.id)?.item;
      if (!current) continue;
      const fromFresh = { url: p.fresh.url, trust: lend(p.fresh) };
      if (p.relation === "confirms") {
        const next = applyConfirmation(current, { ...fromFresh, at: nowIso });
        if (next) store.updateItem(next);
      } else {
        const next = applyContradiction(current, fromFresh);
        if (next) store.updateItem(next);
        store.addDispute(current.id, { ...fromFresh, at: nowIso });
      }
    }
  });

  if (emb && emb.model) {
    try {
      await reembedStale(ctx, emb.model);
    } catch {
      // Re-embedding is housekeeping; the next run tries again.
    }
  }
  finish(stored, seenVerdicts);
  for (const it of stored) ctx.publish({ type: "knowledge.added", data: { itemId: it.id, watcherId: w.id, agentIds: interestedAgents(ctx, it, w.agentIds) } });
  return stored;
}
