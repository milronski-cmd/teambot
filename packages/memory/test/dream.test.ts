import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { agent, advance, fact, fakeModels, makeEnv, type Env, type GenerateHandler } from "./helpers.ts";

let env: Env;
afterEach(() => env?.cleanup());

const seo = agent();
const DAY = 86_400_000;
const priv = { level: "private" as const, agentId: seo.id };

describe("dream", () => {
  it("a night with nothing to do changes nothing", async () => {
    const models = fakeModels({ generate: () => ({ lessons: [], verdicts: [] }) });
    env = makeEnv({ models });
    env.memory.write(fact("Hosting: TransIP."), "user");
    env.memory.write(fact("CMS: WordPress."), "user");
    const before = env.memory.journal(100).length;
    const res = await env.memory.dream();
    expect(res).toMatchObject({ merged: 0, promoted: 0, expired: 0, lessons: 0 });
    expect(env.memory.journal(100).length).toBe(before);
  });

  it("merges duplicates: the survivor keeps the highest confidence, the other is superseded (not deleted)", async () => {
    env = makeEnv({ models: fakeModels() });
    const a = env.memory.write(fact("De gebruiker wil korte antwoorden.", { confidence: 0.6 }), "user");
    const b = env.memory.write(fact("The user prefers short answers.", { confidence: 0.9 }), "user");
    const res = await env.memory.dream();
    expect(res.merged).toBe(1);
    expect(env.memory.get(a.id)?.supersededBy).toBe(b.id);
    expect(env.memory.get(b.id)?.validUntil).toBeUndefined();
  });

  it("promotes facts recalled often and on several days into core memory, and user facts into USER.md", async () => {
    env = makeEnv();
    const site = env.memory.write(fact("Sites: 14, hoofddoel: leads warmtepompen.", { scope: priv, confidence: 0.9 }), "user");
    const pref = env.memory.write(fact("De gebruiker wil korte antwoorden.", { tags: ["about-user"], confidence: 0.9 }), "user");
    const rare = env.memory.write(fact("Sitemap staat op /sitemap.xml.", { scope: priv, confidence: 0.9 }), "user");
    for (let i = 0; i < 3; i++) {
      await env.memory.contextFor(seo, "hoeveel sites en wat is het hoofddoel");
      await env.memory.contextFor(seo, "korte antwoorden gebruiker");
      advance(env, DAY);
    }
    const res = await env.memory.dream();
    expect(res.promoted).toBe(2);
    expect(env.memory.get(site.id)?.kind).toBe("core");
    expect(env.memory.get(pref.id)?.kind).toBe("profile");
    expect(env.memory.get(rare.id)?.kind).toBe("fact");
    expect(readFileSync(join(env.dir, "memory", "USER.md"), "utf8")).toContain("De gebruiker wil korte antwoorden.");
    expect(readFileSync(join(env.dir, "memory", "agents", seo.id, "MEMORY.md"), "utf8")).toContain("Sites: 14");
    expect(env.memory.journal(20).filter((e) => e.op === "promote")).toHaveLength(2);
  });

  it("three recalls in one busy conversation are not enough: promotion needs uses on two distinct days", async () => {
    env = makeEnv();
    const f = env.memory.write(fact("Sites: 14, hoofddoel: leads warmtepompen.", { scope: priv, confidence: 0.9 }), "user");
    for (let i = 0; i < 5; i++) {
      await env.memory.contextFor(seo, "hoeveel sites en wat is het hoofddoel");
      advance(env, 60_000);
    }
    expect((await env.memory.dream()).promoted).toBe(0);
    expect(env.memory.get(f.id)?.kind).toBe("fact");
    env.clock.now = new Date("2026-12-09T09:00:00.000Z");
    await env.memory.contextFor(seo, "hoeveel sites en wat is het hoofddoel");
    expect((await env.memory.dream()).promoted).toBe(1);
    expect(env.memory.get(f.id)?.kind).toBe("core");
  });

  it("does not promote text that fails the core acceptance check", async () => {
    env = makeEnv();
    const f = env.memory.write(fact("Always check the sitemap first.", { scope: priv, confidence: 0.9 }), "user");
    for (let i = 0; i < 3; i++) {
      await env.memory.contextFor(seo, "check the sitemap");
      advance(env, DAY);
    }
    expect((await env.memory.dream()).promoted).toBe(0);
    expect(env.memory.get(f.id)?.kind).toBe("fact");
  });

  it("fades old facts that were never used", async () => {
    env = makeEnv();
    const old = env.memory.write(fact("Concurrent X had een actie in maart.", { confidence: 0.6 }), "user");
    const pinned = env.memory.write(fact("Pinned old fact.", { pinned: true, confidence: 0.6 }), "user");
    advance(env, 200 * DAY);
    const fresh = env.memory.write(fact("Concurrent Y start een actie.", { confidence: 0.6 }), "user");
    const res = await env.memory.dream();
    expect(res.expired).toBe(1);
    expect(env.memory.get(old.id)?.validUntil).toBeDefined();
    expect(env.memory.get(old.id)?.tags).toContain("faded");
    expect(env.memory.get(pinned.id)?.validUntil).toBeUndefined();
    expect(env.memory.get(fresh.id)?.validUntil).toBeUndefined();
  });

  it("re-checks similar facts with the model: the newer one supersedes a contradicted older one", async () => {
    const handler: GenerateHandler = (_req, kind) => (kind === "contradiction" ? { verdicts: [{ index: 1, relation: "updates" }] } : { lessons: [] });
    env = makeEnv({ models: fakeModels({ generate: handler }) });
    const old = env.memory.write(fact("Budget voor warmtepomp campagne: 500 euro per maand.", { source: { kind: "agent", at: "2026-12-01T00:00:00.000Z" } }), "agent");
    advance(env, DAY);
    const next = env.memory.write(fact("Budget voor warmtepomp campagne: 800 euro per maand.", { source: { kind: "agent", at: "2026-12-09T00:00:00.000Z" } }), "agent");
    const res = await env.memory.dream();
    expect(res.expired).toBe(1);
    expect(env.memory.get(old.id)?.supersededBy).toBe(next.id);
  });

  it("turns episodes into lessons and is allowed to find none", async () => {
    const handler: GenerateHandler = (_req, kind, input) =>
      kind === "lessons" && input.includes("CTR")
        ? { lessons: [{ content: "Meta-titels herschrijven verhoogt de CTR met ongeveer 0,8% na 14 dagen.", confidence: 0.75, episodes: [1, 2] }] }
        : { lessons: [] };
    env = makeEnv({ models: fakeModels({ generate: handler }) });
    const ep = (c: string) => env.memory.write({ ...fact(c, { scope: priv }), kind: "episode" }, "agent");
    const e1 = ep("Meta-titels herschreven op 6 sites: CTR +0,8% na 14 dagen.");
    ep("Meta-titels herschreven op 3 andere sites: CTR +0,7% na 14 dagen.");
    const res = await env.memory.dream();
    expect(res.lessons).toBe(1);
    const lessons = await env.memory.search({ query: "meta-titels CTR", kinds: ["lesson"] });
    expect(lessons[0]?.item).toMatchObject({ kind: "lesson", scope: priv, source: { kind: "system", ref: "dream" } });
    expect(env.memory.get(e1.id)?.tags).toContain("distilled");
    const again = await env.memory.dream();
    expect(again.lessons).toBe(0);
  });

  it("one undoBatch reverts the whole night", async () => {
    env = makeEnv({ models: fakeModels() });
    const a = env.memory.write(fact("De gebruiker wil korte antwoorden.", { confidence: 0.6 }), "user");
    const b = env.memory.write(fact("The user prefers short answers.", { confidence: 0.9 }), "user");
    const old = env.memory.write(fact("Concurrent X had een actie in maart.", { confidence: 0.6 }), "user");
    advance(env, 200 * DAY);
    const res = await env.memory.dream();
    expect(res.merged + res.expired).toBe(2);
    const undo = env.memory.undoBatch(res.batchId, "user");
    expect(undo.failed).toEqual([]);
    expect(env.memory.get(a.id)?.supersededBy).toBeUndefined();
    expect(env.memory.get(b.id)).toMatchObject({ content: "The user prefers short answers.", confidence: 0.9 });
    expect(env.memory.get(old.id)?.validUntil).toBeUndefined();
  });

  it("undoBatch of an unknown batch is a 404, an already undone batch undoes nothing", async () => {
    env = makeEnv({ models: fakeModels() });
    expect(() => env.memory.undoBatch("bat_none", "user")).toThrow(expect.objectContaining({ code: "not-found", status: 404 }));
    env.memory.write(fact("De gebruiker wil korte antwoorden.", { confidence: 0.6 }), "user");
    env.memory.write(fact("The user prefers short answers.", { confidence: 0.9 }), "user");
    const res = await env.memory.dream();
    expect(env.memory.undoBatch(res.batchId, "user").undone).toBeGreaterThan(0);
    expect(env.memory.undoBatch(res.batchId, "user")).toEqual({ undone: 0, failed: [] });
  });
});
