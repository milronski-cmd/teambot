import type { EmbedKind, Embeddings } from "@teambot/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "../src/index.ts";
import { CORPUS, PARAPHRASES, RETRIEVAL, UPDATES } from "./bench/fixtures.ts";
import { fakeModels, makeEnv, type Env } from "./helpers.ts";

/**
 * Checks the similarity thresholds against a real embedding model. Runs only when a local OpenAI-compatible
 * endpoint answers (TEAMBOT_LIVE_BASE_URL, default the llama.cpp server of AGENTS.md; TEAMBOT_LIVE_API_KEY and
 * TEAMBOT_LIVE_EMBED_MODEL when it needs them); skips otherwise. Never a paid API: only loopback URLs are used.
 */
const BASE = (process.env.TEAMBOT_LIVE_BASE_URL ?? "http://127.0.0.1:18434/v1").replace(/\/+$/, "");
const KEY = process.env.TEAMBOT_LIVE_API_KEY;
const MODEL = process.env.TEAMBOT_LIVE_EMBED_MODEL ?? "default";

async function liveEmbed(texts: string[], kind?: EmbedKind, signal?: AbortSignal): Promise<Embeddings> {
  const res = await fetch(`${BASE}/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(KEY ? { authorization: `Bearer ${KEY}` } : {}) },
    body: JSON.stringify({ model: MODEL, input: texts }),
    signal: signal ?? AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`embeddings ${res.status} (${kind ?? "passage"})`);
  const body = (await res.json()) as { model?: string; data: { index: number; embedding: number[] }[] };
  const vectors = [...body.data].sort((a, b) => a.index - b.index).map((d) => d.embedding);
  return { vectors, model: `live:${body.model ?? MODEL}` };
}

async function probe(): Promise<string | undefined> {
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(BASE).hostname)) return "not a loopback URL";
  try {
    const res = await liveEmbed(["probe"], "passage", AbortSignal.timeout(3_000));
    return res.vectors[0]?.length ? undefined : "no vectors";
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

const unavailable = await probe();
if (unavailable) console.info(`[memory live] skipped: no local embedding model at ${BASE} (${unavailable})`);

let env: Env;
afterEach(() => env?.cleanup());

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return dot / (Math.sqrt(na * nb) || 1);
}

const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!;
const spread = (xs: number[]) => `p10=${pct(xs, 0.1).toFixed(2)} p50=${pct(xs, 0.5).toFixed(2)} p90=${pct(xs, 0.9).toFixed(2)}`;

describe.skipIf(unavailable !== undefined)("memory with a live local embedding model", () => {
  it("retrieval with the default thresholds: recall@3 and MRR", async () => {
    const models = fakeModels();
    models.embed = (texts, o) => liveEmbed(texts, o?.kind, o?.signal);
    env = makeEnv({ models, limits: { embedTimeoutMs: 30_000 } });
    const ids = new Map(CORPUS.map((c) => [c.key, env.memory.write({ kind: c.kind, scope: { level: "global" }, content: c.content, source: { kind: "user", at: "2026-12-01T00:00:00.000Z" } }, "bench").id]));
    await env.memory.flush();
    let hit3 = 0;
    let rr = 0;
    const misses: string[] = [];
    for (const c of RETRIEVAL) {
      const rank = (await env.memory.search({ query: c.query, limit: 10 })).findIndex((h) => h.item.id === ids.get(c.expect)) + 1;
      if (rank >= 1 && rank <= 3) hit3++;
      else misses.push(`${c.query} -> rank ${rank}`);
      if (rank > 0) rr += 1 / rank;
    }
    console.info(`[memory live] recall@3=${(hit3 / RETRIEVAL.length).toFixed(2)} MRR=${(rr / RETRIEVAL.length).toFixed(2)}`, misses);
    expect(hit3 / RETRIEVAL.length).toBeGreaterThanOrEqual(0.8);
  }, 120_000);

  it("similarity distributions against semanticMinScore, relatedSimilarity and duplicateSimilarity", async () => {
    const passages = (await liveEmbed(CORPUS.map((c) => c.content), "passage")).vectors;
    const queries = (await liveEmbed(RETRIEVAL.map((c) => c.query), "query")).vectors;
    const relevant: number[] = [];
    const other: number[] = [];
    RETRIEVAL.forEach((c, qi) =>
      CORPUS.forEach((p, pi) => (p.key === c.expect ? relevant : other).push(cosine(queries[qi]!, passages[pi]!))),
    );
    const pair = async (pairs: [string, string][]) => {
      const v = (await liveEmbed(pairs.flat(), "passage")).vectors;
      return pairs.map((_, i) => cosine(v[2 * i]!, v[2 * i + 1]!));
    };
    const paraphrase = await pair(PARAPHRASES);
    const digits = (s: string) => (s.match(/\d+/g) ?? []).join(",");
    const sameNumbers = UPDATES.map((u) => [CORPUS.find((c) => c.key === u.key)!.content, u.next] as [string, string]).filter(([a, b]) => digits(a) === digits(b));
    const updates = await pair(sameNumbers);
    const L = DEFAULT_LIMITS;
    console.info(
      [
        `[memory live] query->relevant ${spread(relevant)} | query->other ${spread(other)} | semanticMinScore=${L.semanticMinScore}`,
        `[memory live] paraphrases ${paraphrase.map((s) => s.toFixed(2)).join(" ")} | relatedSimilarity=${L.relatedSimilarity}`,
        `[memory live] updates ${updates.map((s) => s.toFixed(2)).join(" ")} | duplicateSimilarity=${L.duplicateSimilarity}`,
      ].join("\n"),
    );
    expect(pct(relevant, 0.5)).toBeGreaterThan(pct(other, 0.9));
    // A paraphrase below relatedSimilarity is stored twice without asking the model.
    expect(Math.min(...paraphrase)).toBeGreaterThanOrEqual(L.relatedSimilarity);
    // An update with the same numbers at or above duplicateSimilarity would be dropped as a duplicate.
    expect(Math.max(...updates)).toBeLessThan(L.duplicateSimilarity);
  }, 120_000);
});
