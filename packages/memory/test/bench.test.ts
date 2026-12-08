import type { ChatMessage } from "@teambot/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { CONTRADICTIONS, CORPUS, FORGET_KEYS, RETRIEVAL, UPDATES } from "./bench/fixtures.ts";
import { agent, fakeModels, makeEnv, type Env } from "./helpers.ts";

let env: Env;
afterEach(() => env?.cleanup());

const seo = agent();
const limits = { semanticMinScore: 0.2, relatedSimilarity: 0.3 };
const turn = (text: string): ChatMessage[] => [{ role: "user", parts: [{ type: "text", text }] }];

function load(e: Env): Map<string, string> {
  const ids = new Map<string, string>();
  for (const c of CORPUS) {
    const item = e.memory.write({ kind: c.kind, scope: { level: "global" }, content: c.content, source: { kind: "user", at: "2026-12-01T00:00:00.000Z" }, confidence: 0.8 }, "bench");
    ids.set(c.key, item.id);
  }
  return ids;
}

describe("memory benchmark (fake deterministic embedder)", () => {
  it("retrieval: recall@3 and MRR, Dutch and English, cross-language", async () => {
    env = makeEnv({ models: fakeModels(), limits });
    const ids = load(env);
    let hit3 = 0;
    let rr = 0;
    const misses: string[] = [];
    for (const c of RETRIEVAL) {
      const hits = await env.memory.search({ query: c.query, limit: 10 });
      const rank = hits.findIndex((h) => h.item.id === ids.get(c.expect)) + 1;
      if (rank >= 1 && rank <= 3) hit3++;
      else misses.push(`${c.query} -> rank ${rank}`);
      if (rank > 0) rr += 1 / rank;
    }
    const recall3 = hit3 / RETRIEVAL.length;
    const mrr = rr / RETRIEVAL.length;
    console.info(`[memory bench] retrieval recall@3=${recall3.toFixed(2)} MRR=${mrr.toFixed(2)} (${RETRIEVAL.length} queries)`, misses);
    expect(recall3).toBeGreaterThanOrEqual(0.95);
    expect(mrr).toBeGreaterThanOrEqual(0.9);
  });

  it("retrieval without a model (keywords only) still finds same-language facts", async () => {
    env = makeEnv({ limits });
    const ids = load(env);
    const same = RETRIEVAL.filter((c) => !c.needsSemantics);
    let ok = 0;
    for (const c of same) {
      const hits = await env.memory.search({ query: c.query, limit: 3 });
      if (hits.some((h) => h.item.id === ids.get(c.expect))) ok++;
    }
    expect(ok / same.length).toBe(1);
  });

  it("update: the new version wins and the old one is never recalled", async () => {
    env = makeEnv({ models: fakeModels(), limits });
    const ids = load(env);
    let ok = 0;
    for (const u of UPDATES) {
      const next = env.memory.supersede(ids.get(u.key)!, { kind: "fact", scope: { level: "global" }, content: u.next, source: { kind: "user", at: env.clock.now.toISOString() } }, "bench");
      const hits = await env.memory.search({ query: u.query, limit: 5 });
      if (hits[0]?.item.id === next.id && !hits.some((h) => h.item.id === ids.get(u.key))) ok++;
    }
    expect(ok).toBe(UPDATES.length);
  });

  it("contradiction: supersede on update/contradiction, keep user facts against agent guesses, skip duplicates", async () => {
    let ok = 0;
    for (const c of CONTRADICTIONS) {
      const models = fakeModels({
        generate: (_req, kind) =>
          kind === "capture"
            ? { items: [{ kind: "fact", content: c.incoming, confidence: c.fromUser ? 0.95 : 0.6, fromUser: c.fromUser }] }
            : { verdicts: [{ index: 1, relation: c.relation }] },
      });
      env = makeEnv({ models, limits });
      const existing = env.memory.write({ kind: "fact", scope: { level: "global" }, content: c.existing, source: { kind: c.existingSource, at: "2026-12-01T00:00:00.000Z" }, confidence: 0.8 }, "bench");
      const stored = await env.memory.captureFromTurn(seo, turn(`Update: ${c.incoming} (please remember)`), "run_bench");
      const after = env.memory.get(existing.id)!;
      const outcome = after.supersededBy ? "superseded" : "kept";
      if (outcome === c.expect && stored.length > 0 === c.stored) ok++;
      env.cleanup();
    }
    console.info(`[memory bench] contradiction ${ok}/${CONTRADICTIONS.length}`);
    expect(ok).toBe(CONTRADICTIONS.length);
  });

  it("forgetting: forgotten facts are gone from search, index and vectors, and are not re-learned", async () => {
    const models = fakeModels({
      generate: (_req, kind, input) => (kind === "capture" ? { items: CORPUS.filter((c) => input.includes(c.content)).map((c) => ({ kind: "fact", content: c.content, confidence: 0.9, fromUser: true })) } : { verdicts: [] }),
    });
    env = makeEnv({ models, limits });
    const ids = load(env);
    await env.memory.flush();
    let ok = 0;
    for (const key of FORGET_KEYS) {
      const id = ids.get(key)!;
      const content = CORPUS.find((c) => c.key === key)!.content;
      env.memory.forget(id, "user");
      const hits = await env.memory.search({ query: content, limit: 10, includeExpired: true });
      const rows = env.db.get<{ n: number }>("SELECT (SELECT COUNT(*) FROM memory_items WHERE id = ?) + (SELECT COUNT(*) FROM memory_journal WHERE item_id = ? AND (before_json IS NOT NULL OR after_json IS NOT NULL)) AS n", [id, id]);
      const relearned = await env.memory.captureFromTurn(seo, turn(content), "run_bench");
      if (!hits.some((h) => h.item.content === content) && rows?.n === 0 && relearned.length === 0) ok++;
    }
    expect(ok).toBe(FORGET_KEYS.length);
  });
});
