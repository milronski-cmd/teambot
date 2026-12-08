import { newId, type MemoryItem, type MemoryScope } from "@teambot/contracts";
import { z } from "zod";
import { relations, parseJson } from "./capture.ts";
import type { MemoryCore } from "./core.ts";
import { MemoryError } from "./errors.ts";
import { fileFor } from "./markdown.ts";
import type { StoredItem } from "./repo.ts";
import { contentHash, jaccard, keywords, numberSignature } from "./text.ts";
import { cosine, fromBlob } from "./vectors.ts";

// CONTRACT-PROPOSAL: dream() returns batchId and MemoryJournalEntry gets an optional batchId (undo a whole night).
export interface DreamResult {
  merged: number;
  promoted: number;
  expired: number;
  lessons: number;
  /** Journal batch of this run; undoBatch(batchId) reverts the whole night. */
  batchId: string;
}

const LESSONS_SCHEMA = {
  type: "object",
  properties: {
    lessons: {
      type: "array",
      items: {
        type: "object",
        properties: { content: { type: "string" }, confidence: { type: "number" }, episodes: { type: "array", items: { type: "integer" } } },
        required: ["content"],
      },
    },
  },
  required: ["lessons"],
} as const;

const Lessons = z.object({
  lessons: z.array(z.object({ content: z.string().trim().min(3).max(600), confidence: z.number().min(0).max(1).catch(0.7) })).catch([]),
});

const DAY_MS = 86_400_000;
const MERGE_SIMILARITY = 0.95;
const RECHECK_SIMILARITY = 0.75;
const MAX_PROMOTIONS = 5;

const scopeKey = (s: MemoryScope) => `${s.level}|${s.agentId ?? ""}|${s.teamId ?? ""}|${s.projectId ?? ""}`;

/**
 * Nightly maintenance. Deterministic steps (merge exact/near duplicates, fade unused items, promote often
 * recalled facts into bounded core memory) need no model; the contradiction re-check and turning episodes into
 * lessons use the cheap model within a call budget. Every change is journaled in one batch. A night that
 * finds nothing to do changes nothing.
 */
export async function dream(core: MemoryCore): Promise<DreamResult> {
  const batch = newId("dream");
  const actor = "dream";
  const res: DreamResult = { merged: 0, promoted: 0, expired: 0, lessons: 0, batchId: batch };
  core.syncAll();
  await core.flush();
  const now = core.iso();
  const nowMs = core.clock().getTime();
  const model = await core.embeddingModel();
  let calls = 0;

  const vecCache = new Map<number, Float32Array | null>();
  const vecOf = (s: StoredItem): Float32Array | undefined => {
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
      core.record(op, after.id, cur.item, stored.item, actor, batch);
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
          core.repo.setUse(keep.item.id, cur.useCount + drop.useCount, cur.lastUsedAt ?? drop.lastUsedAt);
          if (merged.confidence === cur.item.confidence && merged.pinned === cur.item.pinned && merged.tags.length === cur.item.tags.length) return;
          const after: MemoryItem = { ...cur.item, ...merged, updatedAt: now };
          const stored = core.repo.replace(after, {}, core.entityNames(after.entityIds));
          core.record("merge", after.id, cur.item, stored.item, actor, batch);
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

  // 4. Promote often recalled, confident facts into bounded core memory (acceptance check and budget apply). A fact
  // that core memory already holds (also by hand, in other words) is merged into that entry instead of copied.
  const promotable = core.repo
    .list({ now, kinds: ["fact"], excludeUntrusted: true }, "i.use_count DESC", 200)
    .filter((s) => !gone.has(s.item.id) && s.useCount >= core.limits.promoteMinUses && s.item.confidence >= 0.7);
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
      core.write({ ...s.item, kind, scope }, actor, { op: "promote", batch });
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
      let parsed: z.infer<typeof Lessons> = { lessons: [] };
      try {
        const out = await core.models.generate({
          role: "cheap",
          system: core.prompts.render("lessons"),
          messages: [{ role: "user", parts: [{ type: "text", text: slice.map((e, i) => `${i + 1}. ${e.item.content}`).join("\n") }] }],
          responseSchema: LESSONS_SCHEMA as unknown as Record<string, unknown>,
          temperature: 0,
          maxOutputTokens: 800,
        });
        const p = Lessons.safeParse(parseJson(out));
        if (p.success) parsed = p.data;
      } catch (err) {
        core.log("warn", "lesson distillation failed", { error: String(err) });
        continue;
      }
      const scope = slice[0]!.item.scope;
      const existing = core.repo.list({ now, kinds: ["lesson"], scope }, "i.updated_at DESC", 500);
      for (const l of parsed.lessons) {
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
            actor,
            { batch },
          );
          res.lessons++;
        } catch (err) {
          if (!(err instanceof MemoryError)) throw err;
        }
      }
      for (const e of slice) core.write({ ...e.item, tags: [...e.item.tags, "distilled"] }, actor, { batch });
    }
  }
  return res;
}

/** Survivor first: pinned, then more confident, then newer. */
function rank(a: StoredItem, b: StoredItem): [StoredItem, StoredItem] {
  if (a.item.pinned !== b.item.pinned) return a.item.pinned ? [a, b] : [b, a];
  if (a.item.confidence !== b.item.confidence) return a.item.confidence > b.item.confidence ? [a, b] : [b, a];
  return (a.item.validFrom ?? a.item.updatedAt) >= (b.item.validFrom ?? b.item.updatedAt) ? [a, b] : [b, a];
}
