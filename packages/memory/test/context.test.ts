import { afterEach, describe, expect, it } from "vitest";
import { agent, advance, fact, fakeModels, makeEnv, userSource, type Env } from "./helpers.ts";

let env: Env;
afterEach(() => env?.cleanup());

const seo = agent({ teamId: "tem_seo" });

function seed(e: Env) {
  e.memory.write({ kind: "profile", scope: { level: "global" }, content: "De gebruiker wil korte antwoorden, geen meepraten.", source: userSource() }, "user");
  e.memory.write({ kind: "core", scope: { level: "private", agentId: seo.id }, content: "Sites: 14, hoofddoel: leads warmtepompen.", source: userSource() }, "user");
  e.memory.write({ kind: "core", scope: { level: "team", teamId: "tem_seo" }, content: "Team rapporteert wekelijks op vrijdag.", source: userSource() }, "user");
  e.memory.write({ kind: "core", scope: { level: "private", agentId: "agt_other" }, content: "Other agent private core.", source: userSource() }, "user");
}

describe("contextFor", () => {
  it("returns nothing when there is nothing to say", async () => {
    env = makeEnv({ models: fakeModels() });
    expect(await env.memory.contextFor(seo, "hallo")).toEqual([]);
  });

  it("returns the snapshot (profile + core) and per-turn recall as separate blocks", async () => {
    env = makeEnv();
    seed(env);
    env.memory.write({ kind: "lesson", scope: { level: "private", agentId: seo.id }, content: "Kies domeinen op zoekvolume, niet op merkgevoel.", source: userSource() }, "user");
    env.memory.write(fact("Zoekvolume 'warmtepomp kopen' is 2.400 per maand.", { source: { kind: "api", title: "DataForSEO", at: "2026-12-03T00:00:00.000Z" } }), "user");
    const [snapshot, recall] = await env.memory.contextFor(seo, "Welk domein kiezen we op basis van zoekvolume?");
    expect(snapshot).toContain("<memory-snapshot>");
    expect(snapshot).toContain("De gebruiker wil korte antwoorden");
    expect(snapshot).toContain("Sites: 14");
    expect(snapshot).toContain("Team rapporteert wekelijks");
    expect(snapshot).not.toContain("Other agent private core");
    expect(snapshot).not.toContain("Shared memory");
    expect(snapshot).not.toContain("<!--");
    expect(recall).toContain("<memory-recall>");
    expect(recall).toContain("[lesson] Kies domeinen op zoekvolume");
    expect(recall).toContain("source: api, DataForSEO, 2026-12-03");
    expect(recall).not.toContain("korte antwoorden");
  });

  it("freezes the snapshot per session while its turns keep coming, and refreshes it after an idle gap", async () => {
    env = makeEnv();
    seed(env);
    const task = { sessionId: "tsk_1" };
    const first = (await env.memory.contextFor(seo, "", task))[0]!;
    env.memory.write({ kind: "core", scope: { level: "private", agentId: seo.id }, content: "CMS: WordPress.", source: userSource() }, "agent:agt_seo");
    advance(env, 60_000);
    expect((await env.memory.contextFor(seo, "", task))[0]).toBe(first);
    advance(env, 60_000);
    expect((await env.memory.contextFor(seo, "", task))[0]).toBe(first);
    advance(env, 6 * 60_000);
    expect((await env.memory.contextFor(seo, "", task))[0]).toContain("CMS: WordPress.");
  });

  it("each session has its own snapshot; without a sessionId every call is fresh", async () => {
    env = makeEnv();
    seed(env);
    const inTask = (await env.memory.contextFor(seo, "", { sessionId: "tsk_1" }))[0]!;
    env.memory.write({ kind: "core", scope: { level: "private", agentId: seo.id }, content: "CMS: WordPress.", source: userSource() }, "agent:agt_seo");
    expect((await env.memory.contextFor(seo, "", { sessionId: "tsk_1" }))[0]).toBe(inTask);
    expect((await env.memory.contextFor(seo, "", { sessionId: "thr_chat" }))[0]).toContain("CMS: WordPress.");
    expect((await env.memory.contextFor(seo, ""))[0]).toContain("CMS: WordPress.");
    const other = agent({ id: "agt_other", teamId: "tem_seo" });
    const otherSnap = (await env.memory.contextFor(other, "", { sessionId: "tsk_1" }))[0]!;
    expect(otherSnap).toContain("Other agent private core");
    expect(otherSnap).not.toContain("CMS: WordPress.");
  });

  it("refreshSnapshot(sessionId) shows changes immediately in that session", async () => {
    env = makeEnv();
    seed(env);
    await env.memory.contextFor(seo, "", { sessionId: "thr_1" });
    await env.memory.contextFor(seo, "", { sessionId: "thr_2" });
    env.memory.write({ kind: "core", scope: { level: "private", agentId: seo.id }, content: "CMS: WordPress.", source: userSource() }, "agent:agt_seo");
    env.memory.refreshSnapshot("thr_1");
    expect((await env.memory.contextFor(seo, "", { sessionId: "thr_1" }))[0]).toContain("CMS: WordPress.");
    expect((await env.memory.contextFor(seo, "", { sessionId: "thr_2" }))[0]).not.toContain("CMS: WordPress.");
    env.memory.refreshSnapshot();
    expect((await env.memory.contextFor(seo, "", { sessionId: "thr_2" }))[0]).toContain("CMS: WordPress.");
  });

  it("stays within the token budget: recall is cut first, then snapshot sections", async () => {
    env = makeEnv();
    seed(env);
    for (let i = 0; i < 20; i++) env.memory.write(fact(`Warmtepomp feit ${"abcdefghijklmnopqrst"[i]}${"x".repeat(i)}: ${"detail ".repeat(30)}`), "user");
    const full = await env.memory.contextFor(seo, "warmtepomp feit", { maxTokens: 4000 });
    const small = await env.memory.contextFor(seo, "warmtepomp feit", { maxTokens: 400 });
    const tokens = (parts: string[]) => Math.ceil(parts.join("").length / 4);
    expect(tokens(small)).toBeLessThanOrEqual(400);
    expect(tokens(full)).toBeLessThanOrEqual(4000);
    expect(full.length).toBe(2);
    const tiny = await env.memory.contextFor(seo, "warmtepomp feit", { maxTokens: 120 });
    expect(tokens(tiny)).toBeLessThanOrEqual(120);
    expect(tiny.join("")).toContain("korte antwoorden");
  });

  it("counts recalls as use", async () => {
    env = makeEnv();
    const f = env.memory.write(fact("Zoekvolume warmtepomp kopen: 2.400 per maand."), "user");
    await env.memory.contextFor(seo, "zoekvolume warmtepomp");
    await env.memory.contextFor(seo, "zoekvolume warmtepomp");
    const row = env.db.get<{ use_count: number }>("SELECT use_count FROM memory_items WHERE id = ?", [f.id]);
    expect(row?.use_count).toBe(2);
  });
});
