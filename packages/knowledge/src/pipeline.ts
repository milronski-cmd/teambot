import { z } from "zod";
import { newId, type AgentDefinition, type KnowledgeItem, type Watcher } from "@teambot/contracts";
import type { Ctx } from "./context.ts";
import { generateJson } from "./model.ts";
import { adapters } from "./sources.ts";
import type { StoredItem } from "./store.ts";
import { clip, contentHash, cosine, hostOf, jaccard, siteOf, urlKey } from "./text.ts";
import { applyConfirmation, initialTrust, sourceTrust } from "./trust.ts";
import type { RawEntry } from "./types.ts";

const RelevanceOut = z.object({
  results: z.array(z.object({ i: z.number().int(), agentId: z.string(), score: z.number() })),
});
const SummaryOut = z.object({ items: z.array(z.object({ i: z.number().int(), summary: z.string() })) });
const ConfirmOut = z.object({ pairs: z.array(z.object({ p: z.number().int(), confirms: z.boolean() })) });

const MAX_AGENTS = 12;
const CONFIRM_WINDOW_DAYS = 90;
const SEEN_RETENTION_DAYS = 365;

interface Fresh {
  entry: RawEntry;
  hash: string;
}

/** Agents whose interests decide relevance: the watcher's agents, or every enabled agent when it names none. */
export function relevanceAgents(ctx: Ctx, w: Watcher): AgentDefinition[] {
  if (!ctx.deps.agents) return [];
  if (w.agentIds.length > 0) return w.agentIds.map((id) => ctx.agent(id)).filter((a): a is AgentDefinition => a !== undefined);
  try {
    return ctx.deps.agents.list().filter((a) => a.enabled).slice(0, MAX_AGENTS);
  } catch {
    return [];
  }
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

async function checkConfirmations(ctx: Ctx, pairs: Pair[], signal?: AbortSignal): Promise<boolean[]> {
  const out = pairs.map(() => false);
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
      schema: ConfirmOut,
      ...(signal ? { signal } : {}),
    });
    for (const r of res.pairs) if (r.p >= start && r.p < start + batch.length && r.confirms) out[r.p] = true;
  }
  return out;
}

function similarity(ctx: Ctx, a: { item: KnowledgeItem; embedding?: ArrayLike<number> }, b: StoredItem): number {
  if (a.embedding && b.embedding && a.embedding.length === b.embedding.length) {
    const s = cosine(a.embedding, b.embedding);
    return s >= ctx.limits.similarityThreshold ? s : 0;
  }
  const s = jaccard(`${a.item.title} ${a.item.summary}`, `${b.item.title} ${b.item.summary}`);
  return s >= ctx.limits.lexicalThreshold ? s : 0;
}

/**
 * fetch -> dedupe (content hash, URL, seen keys) -> relevance per agent (batched) -> summary with source
 * -> initial trust -> independent confirmations (similar item on another site, checked by the model) -> store.
 * Entries nobody finds relevant are remembered as seen and not stored as knowledge.
 */
export async function runWatcherPipeline(ctx: Ctx, w: Watcher, signal?: AbortSignal): Promise<KnowledgeItem[]> {
  const { store, limits } = ctx;
  const source = await adapters[w.kind](w, {
    http: ctx.http,
    now: ctx.now,
    githubToken: () => githubToken(ctx),
    snapshot: store.snapshot,
    ...(signal ? { signal } : {}),
  });
  const nowIso = ctx.now().toISOString();

  const entries = [...source.entries].sort((a, b) => (b.publishedAt ?? "").localeCompare(a.publishedAt ?? ""));
  const fresh: Fresh[] = [];
  const batchKeys = new Set<string>();
  for (const entry of entries) {
    if (!entry.title.trim() && !entry.content.trim()) continue;
    const hash = contentHash(entry.title, entry.content);
    const keys = [`h:${hash}`, `k:${entry.key}`, ...(entry.sameUrlMayChange ? [] : [`u:${urlKey(entry.url)}`])];
    if (keys.some((k) => batchKeys.has(k) || store.seen(k))) continue;
    if (store.hasHash(hash) || (!entry.sameUrlMayChange && store.hasUrl(entry.url))) continue;
    keys.forEach((k) => batchKeys.add(k));
    fresh.push({ entry, hash });
    if (fresh.length >= limits.maxEntriesPerRun) break;
  }

  const finish = (items: KnowledgeItem[], seen: { fresh: Fresh; verdict: string }[]) => {
    ctx.deps.db.tx(() => {
      for (const s of seen) {
        const keys = [`h:${s.fresh.hash}`, `k:${s.fresh.entry.key}`, ...(s.fresh.entry.sameUrlMayChange ? [] : [`u:${urlKey(s.fresh.entry.url)}`])];
        store.markSeen(keys, w.id, s.verdict, nowIso);
      }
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
  if (agents.length === 0 && w.agentIds.length > 0 && ctx.deps.agents) {
    throw new Error(`Watcher ${w.id} names agents that do not exist (${w.agentIds.join(", ")}); assign existing agents or remove it`);
  }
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
    const item: KnowledgeItem = {
      id: newId("kno"),
      url: f.entry.url,
      title: clip(f.entry.title || f.entry.url, 300),
      summary: summaries[i] ?? "",
      sourceKind: f.entry.sourceKind,
      trust: initialTrust(f.entry.sourceKind, f.entry.url, officialHosts, f.entry.trust),
      confirmations: [],
      relevance: keptRelevance[i] ?? {},
      fetchedAt: nowIso,
      contentHash: f.hash,
    };
    if (f.entry.publishedAt) item.publishedAt = f.entry.publishedAt;
    return item;
  });

  const embeddings = await ctx.embed(items.map((it) => `${it.title}\n${it.summary}`));
  const existing = store.recentItems(new Date(ctx.now().getTime() - CONFIRM_WINDOW_DAYS * 86_400_000).toISOString());
  const pairs: Pair[] = [];
  items.forEach((item, i) => {
    const probe = embeddings?.[i] ? { item, embedding: embeddings[i] } : { item };
    existing
      .filter((x) => siteOf(x.item.url) !== siteOf(item.url))
      .map((x) => ({ x, s: similarity(ctx, probe, x) }))
      .filter((c) => c.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, 3)
      .forEach((c) => pairs.push({ fresh: item, existing: c.x.item }));
  });
  const confirmed = await checkConfirmations(ctx, pairs, signal);

  const updatedFresh = new Map(items.map((it) => [it.id, it]));
  const confirmedPairs = pairs.filter((_, i) => confirmed[i]);
  for (const p of confirmedPairs) {
    const fr = updatedFresh.get(p.fresh.id) ?? p.fresh;
    const nextFr = applyConfirmation(fr, { url: p.existing.url, trust: sourceTrust(p.existing, officialHosts), at: nowIso });
    if (nextFr) updatedFresh.set(fr.id, nextFr);
  }
  items = items.map((it) => updatedFresh.get(it.id) ?? it);

  // Synchronous from here on: dedupe and existing items are re-read inside the transaction, so a concurrent run
  // (another watcher, a forwarded link) cannot cause a duplicate or a lost confirmation.
  const stored: KnowledgeItem[] = [];
  ctx.deps.db.tx(() => {
    items.forEach((it, i) => {
      if (!kept[i]?.entry.sameUrlMayChange && store.hasUrl(it.url)) return;
      const saved = store.insertItem(it, w.id, embeddings?.[i]);
      if (saved) stored.push(saved);
    });
    const storedIds = new Set(stored.map((it) => it.id));
    for (const p of confirmedPairs) {
      if (!storedIds.has(p.fresh.id)) continue;
      const current = store.item(p.existing.id)?.item;
      const next = current && applyConfirmation(current, { url: p.fresh.url, trust: p.fresh.trust, at: nowIso });
      if (next) store.updateItem(next);
    }
  });
  return finish(stored, seenVerdicts);
}

export async function githubToken(ctx: Ctx): Promise<string | undefined> {
  const vault = ctx.deps.vault;
  if (!vault) return undefined;
  try {
    const login = vault.logins().find((l) => l.service.toLowerCase() === "github" && l.status !== "expired" && l.status !== "error");
    if (!login) return undefined;
    const secret = await vault.getSecret(login.id);
    return secret?.token ?? secret?.apiKey ?? secret?.access_token ?? undefined;
  } catch {
    return undefined;
  }
}
