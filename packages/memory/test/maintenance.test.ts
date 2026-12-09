import { chmodSync, mkdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ChatMessage } from "@teambot/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryError } from "../src/index.ts";
import { agent, fact, fakeModels, makeEnv, userSource, type Env, type GenerateHandler } from "./helpers.ts";

let env: Env;
afterEach(() => env?.cleanup());

const seo = agent();
const priv = { level: "private" as const, agentId: seo.id };
const target = { kind: "core" as const, scope: priv };
const by = "agent:agt_seo";
const memFile = (e: Env) => join(e.dir, "memory", "agents", seo.id, "MEMORY.md");
const core = (content: string) => ({ kind: "core" as const, scope: priv, content, source: userSource() });
const contents = (e: Env) => e.memory.coreEntries(target).entries.map((x) => x.content);

function errorOf(fn: () => unknown): MemoryError | undefined {
  try {
    fn();
  } catch (err) {
    if (err instanceof MemoryError) return err;
    throw err;
  }
  return undefined;
}

describe("undo respects the bounded file", () => {
  it("undo of a delete is refused with a clear error when the entry no longer fits", () => {
    env = makeEnv({ limits: { coreChars: 60 } });
    env.memory.editCore(target, [{ action: "add", content: "Sites: 14, CMS: WordPress." }], by);
    env.memory.editCore(target, [{ action: "remove", old_text: "Sites: 14" }], by);
    env.memory.editCore(target, [{ action: "add", content: "Hosting: TransIP, NL." }, { action: "add", content: "Budget: 800 euro." }], by);
    const del = env.memory.journal(20).find((e) => e.op === "delete")!;
    const err = errorOf(() => env.memory.undo(del.id, "user"));
    expect(err?.code).toBe("over-budget");
    expect(err?.message).toMatch(/^Undo would put agents\/agt_seo\/MEMORY\.md at 70\/60 chars; remove or shorten entries first \(10 chars over\)/);
    expect(contents(env)).toEqual(["Hosting: TransIP, NL.", "Budget: 800 euro."]);
    expect(env.memory.journal(20).find((e) => e.id === del.id)?.undone).toBe(false);
    env.memory.editCore(target, [{ action: "remove", old_text: "Budget" }], by);
    env.memory.undo(del.id, "user");
    expect(contents(env)).toEqual(["Hosting: TransIP, NL.", "Sites: 14, CMS: WordPress."]);
  });

  it("undo of an update that shortened an entry is refused when the longer text no longer fits", () => {
    env = makeEnv({ limits: { coreChars: 60 } });
    env.memory.editCore(target, [{ action: "add", content: "Hosting: TransIP in Amsterdam, Netherlands." }], by);
    env.memory.editCore(target, [{ action: "patch", old_text: "in Amsterdam, Netherlands", content: "NL" }], by);
    env.memory.editCore(target, [{ action: "add", content: "Budget: 800 euro per maand." }], by);
    const update = env.memory.journal(20).find((e) => e.op === "update")!;
    expect(errorOf(() => env.memory.undo(update.id, "user"))?.code).toBe("over-budget");
    expect(contents(env)).toEqual(["Hosting: TransIP NL.", "Budget: 800 euro per maand."]);
  });

  it("undo that would put an entry in the file twice is refused", () => {
    env = makeEnv();
    env.memory.editCore(target, [{ action: "add", content: "CMS: WordPress." }, { action: "add", content: "Sites: 14." }], by);
    env.memory.editCore(target, [{ action: "remove", old_text: "CMS" }], by);
    env.memory.editCore(target, [{ action: "add", content: "CMS: WordPress." }], by);
    const del = env.memory.journal(20).find((e) => e.op === "delete")!;
    expect(errorOf(() => env.memory.undo(del.id, "user"))?.code).toBe("conflict");
    expect(contents(env)).toEqual(["Sites: 14.", "CMS: WordPress."]);
  });

  it("undoing a supersede is refused when the newer version changed afterwards", () => {
    env = makeEnv();
    const old = env.memory.write(fact("Hosting: TransIP."), "user");
    const next = env.memory.supersede(old.id, fact("Hosting: Vimexx."), "user");
    env.memory.write({ ...next, content: "Hosting: Vimexx, since May." }, "user");
    const sup = env.memory.journal(20).find((e) => e.op === "supersede")!;
    expect(errorOf(() => env.memory.undo(sup.id, "user"))?.code).toBe("conflict");
    expect(env.memory.get(old.id)?.supersededBy).toBe(next.id);
    expect(env.memory.get(next.id)?.content).toBe("Hosting: Vimexx, since May.");
  });
});

describe("a Markdown file that cannot be written", () => {
  it("does not fail the write; the file is written again after the next memory write", () => {
    const warnings: string[] = [];
    env = makeEnv({ log: (level, message) => void (level === "warn" && warnings.push(message)) });
    env.memory.write(core("Sites: 14."), "user");
    const file = memFile(env);
    renameSync(file, `${file}.bak`);
    mkdirSync(file);
    const b = env.memory.write(core("CMS: WordPress."), "user");
    expect(env.memory.get(b.id)?.content).toBe("CMS: WordPress.");
    expect(env.memory.pendingFiles()).toEqual(["agents/agt_seo/MEMORY.md"]);
    expect(warnings.filter((w) => w.startsWith("cannot write"))).toHaveLength(1);
    rmdirSync(file);
    renameSync(`${file}.bak`, file);
    env.memory.write(fact("Een ander feit, in een andere tabel."), "user");
    expect(env.memory.pendingFiles()).toEqual([]);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("Sites: 14.");
    expect(text).toContain(`CMS: WordPress. <!-- ${b.id} -->`);
  });

  it.skipIf(process.platform !== "win32")("a hand edit made while it waits wins for what the person changed; the waiting writes are kept", () => {
    env = makeEnv();
    const a = env.memory.write(core("Sites: 14."), "user");
    env.memory.write(core("CMS: WordPress."), "user");
    const file = memFile(env);
    chmodSync(file, 0o444);
    const c = env.memory.write(core("Hosting: TransIP."), "user");
    env.memory.editCore(target, [{ action: "remove", old_text: "CMS" }], by);
    expect(env.memory.pendingFiles()).toEqual(["agents/agt_seo/MEMORY.md"]);
    chmodSync(file, 0o666);
    writeFileSync(file, readFileSync(file, "utf8").replace("Sites: 14.", "Sites: 15."), "utf8");
    env.memory.write(fact("Een ander feit."), "user");
    expect(env.memory.pendingFiles()).toEqual([]);
    expect(contents(env)).toEqual(["Sites: 15.", "Hosting: TransIP."]);
    expect(env.memory.get(a.id)?.content).toBe("Sites: 15.");
    const text = readFileSync(file, "utf8");
    expect(text).toContain(`Hosting: TransIP. <!-- ${c.id} -->`);
    expect(text).not.toContain("WordPress");
  });

  it("an entry the person added without an id marker is not stored twice when the file is read again", () => {
    env = makeEnv();
    env.memory.write(core("Sites: 14."), "user");
    const file = memFile(env);
    writeFileSync(file, `${readFileSync(file, "utf8")}§\nCMS: WordPress.\n`, "utf8");
    expect(env.memory.syncFiles()).toBe(1);
    expect(env.memory.syncFiles()).toBe(0);
    expect(contents(env)).toEqual(["Sites: 14.", "CMS: WordPress."]);
  });
});

describe("entities", () => {
  it("an entity created later is added to the entityIds of the items that name it; undo still works", async () => {
    env = makeEnv();
    const f = env.memory.write(fact("Zonnig BV wil offertes alleen per e-mail ontvangen."), "user");
    const e = env.memory.upsertEntity({ name: "Zonnig BV", type: "company" });
    expect(env.memory.get(f.id)?.entityIds).toEqual([e.id]);
    expect((await env.memory.search({ query: "zonnig" }))[0]?.item.id).toBe(f.id);
    env.memory.undo(env.memory.history(f.id).find((x) => x.op === "create")!.id, "user");
    expect(env.memory.get(f.id)).toBeUndefined();
  });

  it("capture creates entities only for candidates it stores", async () => {
    const models = fakeModels({
      generate: (_req, kind) =>
        kind === "capture"
          ? { items: [{ kind: "fact", content: "Hosting van de site draait bij TransIP.", confidence: 0.9, entities: [{ name: "Vimexx Hosting", type: "company" }] }] }
          : { verdicts: [] },
    });
    env = makeEnv({ models });
    env.memory.write(fact("Hosting van de site draait bij TransIP."), "user");
    const turn: ChatMessage[] = [{ role: "user", parts: [{ type: "text", text: "De hosting draait bij TransIP." }] }];
    expect(await env.memory.captureFromTurn(seo, turn, "run_1")).toEqual([]);
    expect(env.memory.entities()).toEqual([]);
  });

  it("implicit entities nothing links to are pruned; entities the person created stay", async () => {
    env = makeEnv();
    const kept = env.memory.upsertEntity({ name: "Noordwarmte", type: "company" });
    const f = env.memory.write(fact("Offerte gestuurd.", { entityIds: ["Klant Oost"] }), "user");
    expect(env.memory.entities().map((e) => e.name).sort()).toEqual(["Klant Oost", "Noordwarmte"]);
    env.memory.undo(env.memory.history(f.id)[0]!.id, "user");
    await env.memory.dream();
    expect(env.memory.entities().map((e) => e.id)).toEqual([kept.id]);
    const g = env.memory.write({ ...fact("Klant West: offerte gestuurd."), kind: "entity", title: "Klant West" }, "user");
    expect(env.memory.entities().map((e) => e.name)).toContain("Klant West");
    env.memory.forget(g.id, "user");
    expect(env.memory.entities().map((e) => e.id)).toEqual([kept.id]);
  });
});

describe("dream consolidates nearly full core files", () => {
  const ENTRIES = ["Hosting: TransIP in Amsterdam.", "The hosting provider is TransIP, Amsterdam.", "Sites: 14, main goal: heat pump leads."];

  function setup(answer: (input: string) => unknown) {
    const asked: string[] = [];
    const handler: GenerateHandler = (_req, kind, input) => {
      if (kind !== "consolidate") return { lessons: [], verdicts: [] };
      asked.push(input);
      return answer(input);
    };
    env = makeEnv({ models: fakeModels({ generate: handler }), limits: { coreChars: 120 } });
    env.memory.editCore(target, ENTRIES.map((content) => ({ action: "add" as const, content })), by);
    return asked;
  }

  it("merges and shortens entries in the dream batch; undoBatch restores them", async () => {
    const asked = setup(() => ({
      entries: [
        { content: "Hosting: TransIP, Amsterdam.", from: [1, 2] },
        { content: "Sites: 14, goal: heat pump leads.", from: [3] },
      ],
    }));
    const before = env.memory.coreEntries(target).entries;
    const res = await env.memory.dream();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toContain("2. The hosting provider is TransIP, Amsterdam.");
    expect(res.merged).toBe(3);
    expect(contents(env)).toEqual(["Hosting: TransIP, Amsterdam.", "Sites: 14, goal: heat pump leads."]);
    expect(env.memory.get(before[1]!.id)).toMatchObject({ supersededBy: before[0]!.id, tags: ["merged"] });
    expect(readFileSync(memFile(env), "utf8")).not.toContain("hosting provider");
    expect(env.memory.undoBatch(res.batchId, "user")).toEqual({ undone: 3, failed: [] });
    expect(contents(env)).toEqual(ENTRIES);
  });

  it("rejects a plan that loses a number or an entry, or fails the acceptance check, and does not ask again for an unchanged file", async () => {
    const plans = [
      { entries: [{ content: "Hosting: TransIP, Amsterdam.", from: [1, 2] }, { content: "Sites and goal: heat pump leads.", from: [3] }] },
      { entries: [{ content: "Hosting: TransIP, Amsterdam.", from: [1, 2] }] },
      { entries: [{ content: "Always use TransIP.", from: [1, 2] }, { content: "Sites: 14, goal: leads.", from: [3] }] },
    ];
    for (const plan of plans) {
      const asked = setup(() => plan);
      const journal = env.memory.journal(100).length;
      expect((await env.memory.dream()).merged).toBe(0);
      expect(contents(env)).toEqual(ENTRIES);
      expect(env.memory.journal(100).length).toBe(journal);
      await env.memory.dream();
      expect(asked).toHaveLength(1);
      env.cleanup();
    }
  });

  it("a file below the threshold is left alone, and an unchanged answer changes nothing", async () => {
    const asked = setup((input) => ({ entries: input.split("\n").map((line, i) => ({ content: line.replace(/^\d+\. /, ""), from: [i + 1] })) }));
    env.memory.editCore(target, [{ action: "remove", old_text: "The hosting provider" }], by);
    await env.memory.dream();
    expect(asked).toHaveLength(0);
    env.memory.editCore(target, [{ action: "add", content: "The hosting provider is TransIP, Amsterdam." }], by);
    const journal = env.memory.journal(100).length;
    expect(await env.memory.dream()).toMatchObject({ merged: 0, promoted: 0, expired: 0, lessons: 0 });
    expect(asked).toHaveLength(1);
    expect(env.memory.journal(100).length).toBe(journal);
  });
});

describe("dream promotion", () => {
  it("never promotes a web-sourced fact into the unfenced snapshot", async () => {
    env = makeEnv();
    const f = env.memory.write(fact("Warmtepompen van merk X gaan 20 jaar mee.", { scope: priv, confidence: 0.9, source: { kind: "web", url: "https://x.example", at: "2026-12-08T10:00:00.000Z" } }), by);
    env.db.run("UPDATE memory_items SET use_count = 5, use_days = 3 WHERE id = ?", [f.id]);
    expect((await env.memory.dream()).promoted).toBe(0);
    expect(env.memory.get(f.id)?.kind).toBe("fact");
  });
});
