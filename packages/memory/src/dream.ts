import { actor, newId, type DreamResult, type MemoryItem, type MemoryScope } from "@teambot/contracts";
import { z } from "zod";
import { acceptCoreEntry } from "./acceptance.ts";
import { parseJson, relations, responseSchema } from "./capture.ts";
import type { MemoryCore } from "./core.ts";
import { MemoryError } from "./errors.ts";
import { isWebSourced } from "./fence.ts";
import { charCount, fileFor, scopeForFile } from "./markdown.ts";
import type { StoredItem } from "./repo.ts";
import { contentHash, jaccard, keywords, numberSignature, sha256 } from "./text.ts";
import { cosine, fromBlob } from "./vectors.ts";

const Lessons = z.object({
  lessons: z.array(z.object({ content: z.string(), confidence: z.number().min(0).max(1).optional(), episodes: z.array(z.number().int()).optional() })),
});
const LESSONS_SCHEMA = responseSchema(Lessons);

const Consolidated = z.object({
  entries: z.array(z.object({ content: z.string(), from: z.array(z.number().int()) })),
});
const CONSOLIDATED_SCHEMA = responseSchema(Consolidated);

const DAY_MS = 86_400_000;
const MERGE_SIMILARITY = 0.95;
const RECHECK_SIMILARITY = 0.75;
const MAX_PROMOTIONS = 5;

const scopeKey = (s: MemoryScope) => `${s.level}|${s.agentId ?? ""}|${s.teamId ?? ""}|${s.projectId ?? ""}`;
const later = (a: string | undefined, b: string | undefined): string | undefined => (a && b ? (a > b ? a : b) : (a ?? b));

/** Rendered content of each bounded file at its last consolidation attempt: an unchanged file is not sent again. */
const consolidationSeen = new WeakMap<MemoryCore, Map<string, string>>();

/**
 * Nightly maintenance. Deterministic steps (merge exact/near duplicates, fade unused items, promote facts recalled on
 * several days into bounded core memory) need no model; the contradiction re-check, turning episodes into lessons and
 * consolidating nearly full core files use the cheap model within a call budget. Every change is journaled in one
 * batch (undoBatch reverts the night). A night that finds nothing to do changes nothing. Afterwards the journal and
 * orphaned implicit entities are pruned (housekeeping, not part of the batch).
 */
export async function dream(core: MemoryCore): Promise<DreamResult> {
  const batch = newId("dream");
  const by = actor.system("memory");
  const res: DreamResult = { merged: 0, promoted: 0, expired: 0, lessons: 0, batchId: batch };
  core.syncAll();
  await core.flush();
  const now = core.iso();
  const nowMs = core.clock().getTime();
  const model = core.vectorModel();
  let calls = 0;

  const vecCache = new Map<number, Float32Array | null>();
  const vecOf = (s: StoredItem): Float32Array | undefined => {
    if (!model) return undefined;
    if (!vecCache.has(s.rid)) {
      const b = core.repo.vectorOf(s.rid, model);
      vecCache.set(s.rid, b ? fromBlob(b) : null);
    }
    return vecCache.get(s.rid) ?? undefined;
  };
  const similarity = (a: StoredItem, b: StoredItem): number => {
    const va = vecOf(a);
    const vb = vecOf(b);
    if (va && vb) return cosine(va, vb);
    return contentHash(a.item.content) === contentHash(b.item.content) ? 1 : jaccard(keywords(a.item.content), keywords(b.item.content)) * 0.9;
  };
  const expire = (s: StoredItem, patch: Partial<MemoryItem>, op: "supersede" | "update") => {
    core.mutate(() => {
      const cur = core.repo.byId(s.item.id);
      if (!cur || cur.item.validUntil || cur.item.supersededBy) return;
      const after: MemoryItem = { ...cur.item, ...patch, validUntil: now, updatedAt: now };
      const stored = core.repo.replace(after, {}, core.entityNames(after.entityIds));
      core.record(op, after.id, cur.item, stored.item, by, batch);
    });
  };

  // 1. Merge duplicates within the same kind and scope. Episodes are separate events and never merge; facts
  // that differ in a number ("budget 500" vs "budget 800") are left to the contradiction check.
  const active = core.repo.list({ now, kinds: ["fact", "lesson", "knowledge", "entity"] }, "i.updated_at DESC", 2000);
  const groups = new Map<string, StoredItem[]>();
  for (const s of active) {
    const key = `${s.item.kind}|${scopeKey(s.item.scope)}`;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  const gone = new Set<string>();
  for (const items of groups.values()) {
    const list = items.slice(0, 300);
    for (let i = 0; i < list.length; i++) {
      const a = list[i]!;
      if (gone.has(a.item.id)) continue;
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j]!;
        if (gone.has(b.item.id) || numberSignature(a.item.content) !== numberSignature(b.item.content) || similarity(a, b) < MERGE_SIMILARITY) continue;
        const [keep, drop] = rank(a, b);
        expire(drop, { supersededBy: keep.item.id, tags: [...new Set([...drop.item.tags, "merged"])] }, "supersede");
        const merged = { confidence: Math.max(keep.item.confidence, drop.item.confidence), tags: [...new Set([...keep.item.tags, ...drop.item.tags])], pinned: keep.item.pinned || drop.item.pinned };
        core.mutate(() => {
          const cur = core.repo.byId(keep.item.id);
          if (!cur) return;
          core.repo.setUse(keep.item.id, cur.useCount + drop.useCount, Math.max(cur.useDays, drop.useDays), later(cur.lastUsedAt, drop.lastUsedAt));
          if (merged.confidence === cur.item.confidence && merged.pinned === cur.item.pinned && merged.tags.length === cur.item.tags.length) return;
          const after: MemoryItem = { ...cur.item, ...merged, updatedAt: now };
          const stored = core.repo.replace(after, {}, core.entityNames(after.entityIds));
          core.record("merge", after.id, cur.item, stored.item, by, batch);
        });
        gone.add(drop.item.id);
        res.merged++;
        if (drop === a) break;
      }
    }
  }

  // 2. Re-check similar facts for contradictions (newer wins, older gets validUntil + supersededBy).
  if (core.models) {
    const facts = core.repo.list({ now, kinds: ["fact"] }, "i.updated_at DESC", 300);
    for (let i = 0; i < facts.length && calls < core.limits.dreamModelCalls; i++) {
      const newer = facts[i]!;
      if (gone.has(newer.item.id)) continue;
      for (let j = i + 1; j < facts.length && calls < core.limits.dreamModelCalls; j++) {
        const older = facts[j]!;
        if (gone.has(older.item.id) || scopeKey(older.item.scope) !== scopeKey(newer.item.scope)) continue;
        if (!vecOf(newer) || !vecOf(older) || similarity(newer, older) < RECHECK_SIMILARITY) continue;
        calls++;
        const [rel] = await relations(core, newer.item.content, [older.item]);
        if (rel !== "updates" && rel !== "contradicts") continue;
        if (older.item.source.kind === "user" && newer.item.source.kind !== "user") continue;
        expire(older, { supersededBy: newer.item.id }, "supersede");
        gone.add(older.item.id);
        res.expired++;
      }
    }
  }

  // 3. Fade what was never used.
  for (const s of core.repo.list({ now, kinds: ["fact", "episode", "knowledge"] }, "i.updated_at ASC", 2000)) {
    if (gone.has(s.item.id) || s.item.pinned || s.useCount >= 2 || s.item.confidence >= 0.9) continue;
    const last = Date.parse(s.lastUsedAt ?? s.item.updatedAt);
    if (nowMs - last < core.limits.fadeAfterDays * DAY_MS) continue;
    expire(s, { tags: [...new Set([...s.item.tags, "faded"])] }, "update");
    gone.add(s.item.id);
    res.expired++;
  }

  // 4. Promote confident facts recalled often and on several days into bounded core memory (acceptance check and
  // budget apply). Web-sourced facts stay out: the snapshot is not fenced. A fact that core memory already holds
  // (also by hand, in other words) is merged into that entry instead of copied.
  const promotable = core.repo
    .list({ now, kinds: ["fact"], excludeUntrusted: true }, "i.use_count DESC", 200)
    .filter(
      (s) =>
        !gone.has(s.item.id) &&
        !isWebSourced(s.item) &&
        s.useCount >= core.limits.promoteMinUses &&
        s.useDays >= core.limits.promoteMinDays &&
        s.item.confidence >= 0.7,
    );
  for (const s of promotable) {
    if (res.promoted >= MAX_PROMOTIONS) break;
    const toProfile = s.item.tags.includes("about-user");
    const kind = toProfile ? "profile" : "core";
    const scope: MemoryScope = toProfile ? { level: "global" } : s.item.scope;
    try {
      const file = fileFor(kind, scope);
      core.syncFile(file);
      const sig = numberSignature(s.item.content);
      const words = keywords(s.item.content);
      const held = core.repo
        .listFile(file)
        .find((e) => numberSignature(e.item.content) === sig && (similarity(e, s) >= core.limits.duplicateSimilarity || jaccard(words, keywords(e.item.content)) >= 0.8));
      if (held) {
        expire(s, { supersededBy: held.item.id, tags: [...new Set([...s.item.tags, "merged"])] }, "supersede");
        gone.add(s.item.id);
        res.merged++;
        continue;
      }
      core.write({ ...s.item, kind, scope }, by, { op: "promote", batch });
      res.promoted++;
    } catch (err) {
      if (!(err instanceof MemoryError)) throw err;
      core.log("info", "promotion skipped", { id: s.item.id, code: err.code });
    }
  }

  // 5. Episodes -> lessons (allowed to produce nothing).
  if (core.models) {
    const episodes = core.repo.list({ now, kinds: ["episode"] }, "i.created_at ASC", 500).filter((s) => !s.item.tags.includes("distilled"));
    const byScope = new Map<string, StoredItem[]>();
    for (const e of episodes) byScope.set(scopeKey(e.item.scope), [...(byScope.get(scopeKey(e.item.scope)) ?? []), e]);
    for (const group of byScope.values()) {
      if (group.length < 2 || calls >= core.limits.dreamModelCalls) continue;
      const slice = group.slice(0, 20);
      calls++;
      let lessons: { content: string; confidence: number }[] = [];
      try {
        const out = await core.models.generate({
          role: "cheap",
          system: core.prompts.render("lessons"),
          messages: [{ role: "user", parts: [{ type: "text", text: slice.map((e, i) => `${i + 1}. ${e.item.content}`).join("\n") }] }],
          responseSchema: LESSONS_SCHEMA,
          temperature: 0,
          maxOutputTokens: 800,
        });
        const raw = parseJson(out) as { lessons?: unknown } | undefined;
        lessons = (Array.isArray(raw?.lessons) ? raw.lessons : []).flatMap((l) => {
          const r = Lessons.shape.lessons.element.safeParse(l);
          const content = r.success ? r.data.content.trim() : "";
          return content.length >= 3 && content.length <= 600 ? [{ content, confidence: r.data?.confidence ?? 0.7 }] : [];
        });
      } catch (err) {
        core.log("warn", "lesson distillation failed", { error: String(err) });
        continue;
      }
      const scope = slice[0]!.item.scope;
      const existing = core.repo.list({ now, kinds: ["lesson"], scope }, "i.updated_at DESC", 500);
      for (const l of lessons) {
        const w = keywords(l.content);
        if (existing.some((x) => contentHash(x.item.content) === contentHash(l.content) || jaccard(w, keywords(x.item.content)) >= 0.8)) continue;
        try {
          core.write(
            {
              kind: "lesson",
              scope,
              content: l.content,
              source: { kind: "system", ref: "dream", title: "episodes", at: now },
              confidence: l.confidence,
              entityIds: [...new Set(slice.flatMap((e) => e.item.entityIds))],
              tags: ["from-episodes"],
            },
            by,
            { batch },
          );
          res.lessons++;
        } catch (err) {
          if (!(err instanceof MemoryError)) throw err;
        }
      }
      for (const e of slice) core.write({ ...e.item, tags: [...e.item.tags, "distilled"] }, by, { batch });
    }
  }

  // 6. Consolidate bounded files that are nearly full (merge entries that belong together, shorten wordy ones).
  if (core.models) {
    const seen = consolidationSeen.get(core) ?? new Map<string, string>();
    consolidationSeen.set(core, seen);
    for (const file of core.knownFiles()) {
      if (calls >= core.limits.dreamModelCalls) break;
      core.syncFile(file);
      const entries = core.repo.listFile(file);
      const { kind } = scopeForFile(file);
      const limit = core.limitFor(kind);
      const chars = charCount(entries.map((e) => e.item.content));
      const stamp = sha256(entries.map((e) => `${e.item.id}:${e.item.content}`).join("\n"));
      if (entries.length < 2 || chars < limit * core.limits.consolidateAt || seen.get(file) === stamp) continue;
      seen.set(file, stamp);
      calls++;
      const plan = await consolidationPlan(core, entries, chars, limit);
      if (!plan) continue;
      res.merged += core.consolidate(file, entries, plan, by, batch);
    }
  }

  const pruned = core.pruneJournal();
  const entities = core.pruneEntities();
  if (pruned + entities > 0) core.log("info", "memory housekeeping", { journalEntries: pruned, entities });
  return res;
}

/** A consolidation group: the new text and the entries (indices into the file's entries) it replaces. */
export interface ConsolidationGroup {
  content: string;
  from: number[];
}

/**
 * Asks the cheap model to consolidate a nearly full file and checks the answer: every entry covered exactly once, no
 * number lost, every new entry passes the core acceptance check, and the file gets shorter. Anything else: no change.
 */
async function consolidationPlan(core: MemoryCore, entries: StoredItem[], chars: number, limit: number): Promise<ConsolidationGroup[] | undefined> {
  const models = core.models;
  if (!models) return undefined;
  let groups: ConsolidationGroup[];
  try {
    const out = await models.generate({
      role: "cheap",
      system: core.prompts.render("consolidate", { chars: String(chars), limit: String(limit) }),
      messages: [{ role: "user", parts: [{ type: "text", text: entries.map((e, i) => `${i + 1}. ${e.item.content}`).join("\n") }] }],
      responseSchema: CONSOLIDATED_SCHEMA,
      temperature: 0,
      maxOutputTokens: 1500,
    });
    const parsed = Consolidated.safeParse(parseJson(out));
    if (!parsed.success) return undefined;
    groups = parsed.data.entries.map((g) => ({ content: g.content.trim(), from: [...new Set(g.from)].map((n) => n - 1) }));
  } catch (err) {
    core.log("warn", "core consolidation failed", { error: String(err) });
    return undefined;
  }
  const reject = (why: string) => {
    core.log("info", "core consolidation rejected", { reason: why });
    return undefined;
  };
  const covered = groups.flatMap((g) => g.from);
  if (covered.length !== entries.length || new Set(covered).size !== entries.length || covered.some((i) => i < 0 || i >= entries.length)) return reject("entries not covered exactly once");
  if (groups.some((g) => !g.content)) return reject("empty entry");
  for (const g of groups) {
    const have = new Set(numberSignature(g.content).split("|").filter(Boolean));
    const need = g.from.flatMap((i) => numberSignature(entries[i]!.item.content).split("|").filter(Boolean));
    if (need.some((n) => !have.has(n))) return reject("a number was lost");
    const unchanged = g.from.length === 1 && entries[g.from[0]!]!.item.content === g.content;
    if (!unchanged && !acceptCoreEntry(g.content).ok) return reject("an entry fails the acceptance check");
  }
  if (charCount(groups.map((g) => g.content)) >= chars) return reject("not shorter");
  if (groups.every((g) => g.from.length === 1 && entries[g.from[0]!]!.item.content === g.content)) return undefined;
  return groups;
}

/** Survivor first: pinned, then more confident, then newer. */
function rank(a: StoredItem, b: StoredItem): [StoredItem, StoredItem] {
  if (a.item.pinned !== b.item.pinned) return a.item.pinned ? [a, b] : [b, a];
  if (a.item.confidence !== b.item.confidence) return a.item.confidence > b.item.confidence ? [a, b] : [b, a];
  return (a.item.validFrom ?? a.item.updatedAt) >= (b.item.validFrom ?? b.item.updatedAt) ? [a, b] : [b, a];
}
