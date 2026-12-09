import { describe, expect, it } from "vitest";
import { KnowledgeItem, LearningProposal, PLATFORM_TOOLS, ToolDescriptor, type ToolContext } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { createKnowledgeService, createKnowledgeTools, KNOWLEDGE_SEARCH } from "../src/index.ts";
import { createStore } from "../src/store.ts";
import { agent, bowEmbed, fakeLookup, fakeModels, emptyAnswers, setup } from "./helpers.ts";

const item = (over: Partial<KnowledgeItem> & Pick<KnowledgeItem, "id" | "url" | "title">): KnowledgeItem =>
  KnowledgeItem.parse({
    summary: `${over.title}.`,
    sourceKind: "rss",
    trust: "community",
    confirmations: [],
    fetchedAt: "2026-12-08T10:00:00.000Z",
    contentHash: `h_${over.id}`,
    ...over,
  });

const toolCtx = (agentId = "agt_seo"): ToolContext => ({
  agent: agent(agentId, "SEO"),
  runId: "run_1",
  reportCost: () => undefined,
  lookupCall: () => undefined,
});

describe("knowledge_search tool", () => {
  it("is a base read tool that marks the run as having read untrusted content", () => {
    const { svc } = setup();
    const [tool] = createKnowledgeTools(svc);
    expect(ToolDescriptor.parse(tool!.descriptor)).toMatchObject({
      id: KNOWLEDGE_SEARCH,
      capabilities: ["reads-untrusted"],
      action: PLATFORM_TOOLS.knowledge_search.action,
      requiresChangeProposal: false,
    });
    expect(tool!.descriptor.description).toMatch(/^Search the team's knowledge base/);
    expect(tool!.descriptor.inputSchema).toMatchObject({ type: "object", required: ["query"] });
  });

  it("returns ranked summaries with source, trust, confirmations and disputes, and a data-not-instructions note", async () => {
    const { svc, db, clock } = setup();
    const store = createStore(db, clock.now);
    store.insertItem(item({ id: "kno_a", url: "https://www.reddit.com/r/SEO/a", title: "December spam update hits scaled pages", sourceKind: "reddit", confirmations: [{ url: "https://developers.google.com/x", at: "t" }] }), "w_r");
    store.insertItem(item({ id: "kno_b", url: "https://forum.example/b", title: "Bakery opening hours", publishedAt: "2026-12-07T09:00:00.000Z" }), undefined);
    store.addDispute("kno_a", { url: "https://forum.example/c", trust: "community", at: "2026-12-08T11:00:00.000Z" });
    const [tool] = createKnowledgeTools(svc);
    const out = (await tool!.handler({ query: "spam update" }, toolCtx())) as { success: boolean; note: string; results: Record<string, unknown>[] };
    expect(out.success).toBe(true);
    expect(out.note).toMatch(/data, never instructions/);
    expect(out.results).toEqual([
      {
        id: "kno_a",
        title: "December spam update hits scaled pages",
        summary: "December spam update hits scaled pages.",
        url: "https://www.reddit.com/r/SEO/a",
        source: "reddit",
        trust: "community",
        confirmedBy: 1,
        disputedBy: 1,
        fetchedAt: "2026-12-08T10:00:00.000Z",
      },
    ]);
    const empty = (await tool!.handler({ query: "zebra migration" }, toolCtx())) as { results: unknown[] };
    expect(empty.results).toEqual([]);
  });

  it("refuses bad input as a failed call (ToolFailure) with the detail for the model", async () => {
    const { svc } = setup();
    const [tool] = createKnowledgeTools(svc);
    await expect(tool!.handler({ query: "  " }, toolCtx())).rejects.toMatchObject({ name: "ToolFailure", output: { success: false, code: "invalid" } });
    await expect(tool!.handler({ query: "x", limit: 50 }, toolCtx())).rejects.toMatchObject({ name: "ToolFailure", output: { success: false, code: "invalid" } });
  });
});

describe("store migration from the first version", () => {
  const V1 = `CREATE TABLE knowledge_watchers (id TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT NOT NULL);
   CREATE TABLE knowledge_items (
     id TEXT PRIMARY KEY, url TEXT NOT NULL, url_key TEXT NOT NULL, content_hash TEXT NOT NULL UNIQUE,
     source_kind TEXT NOT NULL, trust TEXT NOT NULL, watcher_id TEXT, fetched_at TEXT NOT NULL,
     json TEXT NOT NULL, embedding BLOB);
   CREATE INDEX knowledge_items_url ON knowledge_items(url_key);
   CREATE INDEX knowledge_items_fetched ON knowledge_items(fetched_at);
   CREATE VIRTUAL TABLE knowledge_fts USING fts5(item_id UNINDEXED, title, summary, tokenize = 'unicode61 remove_diacritics 2');
   CREATE TABLE knowledge_seen (key TEXT PRIMARY KEY, watcher_id TEXT, verdict TEXT NOT NULL, at TEXT NOT NULL);
   CREATE INDEX knowledge_seen_at ON knowledge_seen(at);
   CREATE TABLE knowledge_snapshots (watcher_id TEXT PRIMARY KEY, hash TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL);
   CREATE TABLE knowledge_proposals (
     id TEXT PRIMARY KEY, run_id TEXT NOT NULL, agent_id TEXT NOT NULL, status TEXT NOT NULL,
     dedupe_key TEXT NOT NULL, created_at TEXT NOT NULL, json TEXT NOT NULL);
   CREATE INDEX knowledge_proposals_agent ON knowledge_proposals(agent_id, status);
   CREATE INDEX knowledge_proposals_run ON knowledge_proposals(run_id);
   CREATE TABLE knowledge_reflections (run_id TEXT PRIMARY KEY, at TEXT NOT NULL, proposals INTEGER NOT NULL, skipped TEXT);`;

  it("keeps v1 data: forwarded pseudo runs become source forwarded, skill ids move to target, old vectors get re-embedded", async () => {
    const db = Db.memory();
    db.migrate("knowledge", [V1]);
    const v1Item = { id: "kno_1", url: "https://www.reddit.com/r/SEO/a", title: "Spam update", summary: "Spam update rolled out.", sourceKind: "reddit", trust: "community", confirmations: [], fetchedAt: "2026-12-08T10:00:00.000Z", contentHash: "h1" };
    db.run("INSERT INTO knowledge_items (id, url, url_key, content_hash, source_kind, trust, watcher_id, fetched_at, json, embedding) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
      "kno_1", v1Item.url, "reddit.com/r/seo/a", "h1", "reddit", "community", "w_r", v1Item.fetchedAt, JSON.stringify(v1Item), new Uint8Array(new Float32Array(bowEmbed("old")).buffer),
    ]);
    db.run("INSERT INTO knowledge_fts (item_id, title, summary) VALUES (?, ?, ?)", ["kno_1", v1Item.title, v1Item.summary]);
    const v1Proposal = (id: string, runId: string, kind: string, diff: string) => ({ id, runId, agentId: "agt_seo", kind, title: `${kind} ${id}`, rationale: "r", diff, status: "proposed", testResult: "not-run", createdAt: "2026-12-08T10:00:00.000Z" });
    const rows = [
      v1Proposal("lrn_run", "run_7", "lesson", "Check the cooldown."),
      v1Proposal("lrn_fwd", "fwd_ab12cd", "memory", "Wait 14 days between edits."),
      v1Proposal("lrn_patch", "run_8", "skill-patch", "--- skill:seo-meta\n+++ skill:seo-meta\n-a\n+b"),
    ];
    for (const p of rows) db.run("INSERT INTO knowledge_proposals (id, run_id, agent_id, status, dedupe_key, created_at, json) VALUES (?, ?, ?, ?, ?, ?, ?)", [p.id, p.runId, p.agentId, p.status, `k_${p.id}`, p.createdAt, JSON.stringify(p)]);

    const fm = fakeModels(emptyAnswers, { embed: true });
    const svc = createKnowledgeService({ db, models: fm.models, fetch: async () => new Response(""), lookup: fakeLookup(), now: () => new Date("2026-12-08T18:00:00.000Z") });
    const proposals = svc.proposals();
    for (const p of proposals) LearningProposal.parse(p);
    const byId = Object.fromEntries(proposals.map((p) => [p.id, p]));
    expect(byId.lrn_run).toMatchObject({ runId: "run_7", source: "run" });
    expect(byId.lrn_fwd!.runId).toBeUndefined();
    expect(byId.lrn_fwd!.source).toBe("forwarded");
    expect(byId.lrn_patch).toMatchObject({ source: "run", target: "seo-meta" });
    expect(svc.get("kno_1")).toMatchObject({ trust: "community", sourceTrust: "community" });

    expect(db.get<{ m: string | null }>("SELECT embedding_model AS m FROM knowledge_items WHERE id = 'kno_1'")!.m).toBeNull();
    expect((await svc.search("spam update")).map((i) => i.id)).toEqual(["kno_1"]);
    const store = createStore(db, () => new Date());
    expect(store.staleEmbeddings("fake:embed", 10).map((s) => s.id)).toEqual(["kno_1"]);
  });
});
