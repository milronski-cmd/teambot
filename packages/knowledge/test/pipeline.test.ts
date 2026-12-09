import { describe, expect, it } from "vitest";
import { GOOGLE_UPDATE_FEEDS, redditUrls } from "../src/sources.ts";
import { createStore } from "../src/store.ts";
import { agent, fakeAgents, fakeEvents, fixture, setup, watcher, type ModelHandler } from "./helpers.ts";

const seo = agent("agt_seo", "SEO specialist", "Keeps 14 websites ranking in Google; watches algorithm updates, spam policies and Search Console.");
const cal = agent("agt_cal", "Calendar assistant", "Plans meetings and reminders.");

const googleRoutes = {
  [GOOGLE_UPDATE_FEEDS[0]!]: { body: fixture("google-search-blog.xml") },
  [GOOGLE_UPDATE_FEEDS[1]!]: { body: fixture("google-status.atom") },
};
const redditWatcher = watcher({ id: "w_reddit", kind: "reddit", target: "r/SEO", agentIds: ["agt_seo"] });
const redditRoutes = { [redditUrls(redditWatcher).json]: { body: fixture("reddit-new.json") } };

/** Relevance: SEO agent cares about spam/Search Console/internal links; the calendar agent about nothing here. */
const handler: ModelHandler = (name, input) => {
  if (name === "knowledge_relevance") {
    return {
      results: input.entries.flatMap((e: { i: number; title: string }) => [
        { i: e.i, agentId: "agt_seo", score: /spam|search console|internal links/i.test(e.title) ? 0.9 : 0.2 },
        { i: e.i, agentId: "agt_cal", score: 0.05 },
      ]),
    };
  }
  if (name === "knowledge_summaries") return { items: input.entries.map((e: { i: number; title: string; site: string }) => ({ i: e.i, summary: `${e.site} reports: ${e.title}.` })) };
  if (name === "knowledge_confirmations") {
    return {
      pairs: input.pairs.map((p: { p: number; a: { title: string }; b: { title: string } }) => ({
        p: p.p,
        relation: /spam update/i.test(p.a.title) && /spam update/i.test(p.b.title) ? "confirms" : "unrelated",
      })),
    };
  }
  throw new Error(`unexpected call ${name}`);
};

describe("runWatcher pipeline", () => {
  it("fetches, scores per agent, summarises with source, stores official items; a second run finds nothing and costs nothing", async () => {
    const { svc, model } = setup({ handler, routes: googleRoutes, agents: fakeAgents([seo, cal]) });
    svc.upsertWatcher(watcher({ id: "w_google", kind: "google-updates", target: "" }));

    const items = await svc.runWatcher("w_google");
    expect(items.map((i) => i.title).sort()).toEqual([
      "Deeper insights into your Search generative AI and property group performance in Search Console",
      "UPDATE: December 2026 spam update",
    ]);
    for (const it of items) {
      expect(it.trust).toBe("official");
      expect(it.sourceKind).toBe("google-updates");
      expect(it.relevance.agt_seo).toBe(0.9);
      expect(it.summary).toMatch(/reports:/);
      expect(it.contentHash).toMatch(/^[0-9a-f]{64}$/);
    }
    const relevanceInput = model.named("knowledge_relevance")[0]!.input;
    expect(relevanceInput.agents.map((a: { id: string }) => a.id)).toEqual(["agt_seo", "agt_cal"]);
    expect(Object.keys(relevanceInput.entries[0]).sort()).toEqual(["i", "site", "text", "title"]);
    expect(svc.watchers()[0]!.lastRunAt).toBe("2026-12-08T18:00:00.000Z");

    const callsBefore = model.calls.length;
    expect(await svc.runWatcher("w_google")).toEqual([]);
    expect(model.calls.length).toBe(callsBefore);
  });

  it("does not store entries nobody finds relevant, and does not judge them again", async () => {
    const { svc, model } = setup({ handler, routes: redditRoutes, agents: fakeAgents([seo]) });
    svc.upsertWatcher(redditWatcher);
    const items = await svc.runWatcher("w_reddit");
    expect(items.map((i) => i.title)).not.toContain("What is the best free rank tracker?");
    expect(items).toHaveLength(2);
    expect(await svc.search("tracker")).toEqual([]);
    const relevanceCalls = model.named("knowledge_relevance").length;
    await svc.runWatcher("w_reddit");
    expect(model.named("knowledge_relevance").length).toBe(relevanceCalls);
  });

  it("keeps community knowledge as community (not down-ranked) and raises it when an official source confirms it", async () => {
    const { svc } = setup({ handler, routes: { ...redditRoutes, ...googleRoutes }, agents: fakeAgents([seo]), embed: true, limits: { similarityThreshold: 0.2 } });
    svc.upsertWatcher(redditWatcher);
    svc.upsertWatcher(watcher({ id: "w_google", kind: "google-updates", target: "", agentIds: ["agt_seo"] }));

    const community = await svc.runWatcher("w_reddit");
    const spamPost = community.find((i) => i.title.startsWith("December spam update"))!;
    expect(spamPost.trust).toBe("community");

    const official = await svc.runWatcher("w_google");
    const status = official.find((i) => i.title === "UPDATE: December 2026 spam update")!;
    expect(status.trust).toBe("official");
    expect(status.confirmations.map((c) => c.url)).toEqual([spamPost.url]);

    const raised = svc.get(spamPost.id)!;
    expect(raised.trust).toBe("official");
    expect(raised.confirmations).toEqual([{ url: status.url, at: "2026-12-08T18:00:00.000Z" }]);
    const caseStudy = community.find((i) => i.title.startsWith("Case study"))!;
    expect(svc.get(caseStudy.id)!.trust).toBe("community");
  });

  it("lifts an unverified blog item to community when an independent community source confirms it", async () => {
    const blogFeed = `<rss><channel><title>Some SEO blog</title><item><title>Spam update hits scaled AI pages</title><link>https://some-seo-blog.example/spam-update</link><description>Our sites with scaled AI content lost impressions after the December spam update.</description><pubDate>Mon, 08 Dec 2026 12:00:00 GMT</pubDate></item></channel></rss>`;
    const { svc } = setup({ handler, routes: { ...redditRoutes, "https://some-seo-blog.example/feed": { body: blogFeed } }, agents: fakeAgents([seo]), limits: { lexicalThreshold: 0.1 } });
    svc.upsertWatcher(watcher({ id: "w_blog", kind: "rss", target: "https://some-seo-blog.example/feed", agentIds: ["agt_seo"] }));
    svc.upsertWatcher(redditWatcher);
    const [blog] = await svc.runWatcher("w_blog");
    expect(blog!.trust).toBe("unverified");
    await svc.runWatcher("w_reddit");
    expect(svc.get(blog!.id)!.trust).toBe("community");
    expect(svc.get(blog!.id)!.confirmations[0]!.url).toContain("reddit.com/r/SEO/comments/1pz0001");
  });

  it("does not raise trust when the model says the similar item does not confirm the claim", async () => {
    const noConfirm: ModelHandler = (name, input, req) => (name === "knowledge_confirmations" ? { pairs: [] } : handler(name, input, req));
    const { svc, model } = setup({ handler: noConfirm, routes: { ...redditRoutes, ...googleRoutes }, agents: fakeAgents([seo]), embed: true, limits: { similarityThreshold: 0.2 } });
    svc.upsertWatcher(redditWatcher);
    svc.upsertWatcher(watcher({ id: "w_google", kind: "google-updates", target: "", agentIds: ["agt_seo"] }));
    const community = await svc.runWatcher("w_reddit");
    await svc.runWatcher("w_google");
    expect(model.named("knowledge_confirmations").length).toBeGreaterThan(0);
    for (const it of community) expect(svc.get(it.id)!.trust).toBe("community");
  });

  it("a raised item lends only the trust of its own source, so trust does not spread from item to item", async () => {
    const confirmAll: ModelHandler = (name, input, req) =>
      name === "knowledge_confirmations" ? { pairs: input.pairs.map((p: { p: number }) => ({ p: p.p, relation: "confirms" })) } : handler(name, input, req);
    const blogFeed = `<rss><channel><title>Blog</title><item><title>Spam update hits scaled AI pages</title><link>https://some-seo-blog.example/spam</link><description>Sites with scaled AI content lost impressions after the December spam update.</description></item></channel></rss>`;
    const { svc, db } = setup({ handler: confirmAll, routes: { "https://some-seo-blog.example/feed": { body: blogFeed } }, agents: fakeAgents([seo]), limits: { lexicalThreshold: 0.1 } });
    createStore(db, () => new Date()).insertItem(
      {
        id: "kno_red",
        url: "https://www.reddit.com/r/SEO/comments/x/spam_update/",
        title: "Spam update hits scaled AI pages",
        summary: "A Reddit user reports scaled AI pages lost impressions after the December spam update.",
        sourceKind: "reddit",
        trust: "own-result",
        confirmations: [{ url: "chg_1", at: "2026-12-07T10:00:00.000Z" }],
        relevance: {},
        fetchedAt: "2026-12-08T10:00:00.000Z",
        contentHash: "a".repeat(64),
      },
      undefined,
    );
    svc.upsertWatcher(watcher({ id: "w_blog", kind: "rss", target: "https://some-seo-blog.example/feed", agentIds: ["agt_seo"] }));
    const [blog] = await svc.runWatcher("w_blog");
    expect(blog!.trust).toBe("community");
    expect(blog!.confirmations.map((c) => c.url)).toEqual(["https://www.reddit.com/r/SEO/comments/x/spam_update/"]);
    expect(svc.get("kno_red")).toMatchObject({ trust: "own-result", confirmations: [{ url: "chg_1" }, { url: "https://some-seo-blog.example/spam" }] });
  });

  it("two watchers that find the same content at the same time store it once and neither run fails", async () => {
    const feed = (link: string) =>
      `<rss><channel><title>F</title><item><title>December spam update rolling out</title><link>${link}</link><description>Google started the December spam update today.</description></item></channel></rss>`;
    const { svc } = setup({
      handler,
      agents: fakeAgents([seo]),
      routes: { "https://a.example/feed": { body: feed("https://a.example/post") }, "https://b.example/feed": { body: feed("https://b.example/post") } },
    });
    svc.upsertWatcher(watcher({ id: "w_a", kind: "rss", target: "https://a.example/feed", agentIds: ["agt_seo"] }));
    svc.upsertWatcher(watcher({ id: "w_b", kind: "rss", target: "https://b.example/feed", agentIds: ["agt_seo"] }));
    const [a, b] = await Promise.all([svc.runWatcher("w_a"), svc.runWatcher("w_b")]);
    expect(a.length + b.length).toBe(1);
    expect(await svc.search("")).toHaveLength(1);
  });

  it("re-targeting a web page watcher starts a new baseline instead of reporting the other page as a change", async () => {
    const one = "https://ex.org/one";
    const two = "https://ex.org/two";
    const { svc, model } = setup({
      handler,
      routes: { [one]: { body: fixture("page-v1.html"), contentType: "text/html" }, [two]: { body: fixture("page-v3-change.html"), contentType: "text/html" } },
    });
    svc.upsertWatcher(watcher({ id: "w_page", kind: "web-page", target: one }));
    expect(await svc.runWatcher("w_page")).toEqual([]);
    svc.upsertWatcher(watcher({ id: "w_page", kind: "web-page", target: two }));
    expect(svc.watchers()[0]!.lastRunAt).toBe("2026-12-08T18:00:00.000Z");
    expect(await svc.runWatcher("w_page")).toEqual([]);
    expect(model.calls).toHaveLength(0);
  });

  it("reports a failing model as a warning, rethrows, and retries the same entries next run", async () => {
    let fail = true;
    const flaky: ModelHandler = (name, input, req) => {
      if (fail && name === "knowledge_relevance") throw new Error("provider down");
      return handler(name, input, req);
    };
    const events = fakeEvents();
    const { svc } = setup({ handler: flaky, routes: redditRoutes, agents: fakeAgents([seo]), events: events.bus });
    svc.upsertWatcher(redditWatcher);
    await expect(svc.runWatcher("w_reddit")).rejects.toThrow("provider down");
    expect(events.published).toEqual([{ type: "system", data: { level: "warn", message: expect.stringContaining("w_reddit") } }]);
    fail = false;
    expect(await svc.runWatcher("w_reddit")).toHaveLength(2);
  });

  it("without an agent registry keeps every new entry and makes no relevance call", async () => {
    const { svc, model } = setup({ handler, routes: redditRoutes });
    svc.upsertWatcher(redditWatcher);
    const items = await svc.runWatcher("w_reddit");
    expect(items).toHaveLength(3);
    expect(items.every((i) => Object.keys(i.relevance).length === 0)).toBe(true);
    expect(model.named("knowledge_relevance")).toHaveLength(0);
  });

  it("a watcher whose agents were all removed fails loudly instead of storing everything for nobody", async () => {
    const events = fakeEvents();
    const { svc, model } = setup({ handler, routes: redditRoutes, agents: fakeAgents([seo]), events: events.bus });
    svc.upsertWatcher({ ...redditWatcher, agentIds: ["agt_gone"] });
    await expect(svc.runWatcher("w_reddit")).rejects.toThrow(/agt_gone/);
    expect(model.calls).toHaveLength(0);
    expect(events.published).toHaveLength(1);
  });

  it("ignores relevance scores for unknown agents or entries and clamps scores", async () => {
    const odd: ModelHandler = (name, input, req) =>
      name === "knowledge_relevance"
        ? { results: [{ i: 0, agentId: "agt_seo", score: 7 }, { i: 99, agentId: "agt_seo", score: 1 }, { i: 1, agentId: "agt_evil", score: 1 }] }
        : handler(name, input, req);
    const { svc } = setup({ handler: odd, routes: redditRoutes, agents: fakeAgents([seo]) });
    svc.upsertWatcher(redditWatcher);
    const items = await svc.runWatcher("w_reddit");
    expect(items).toHaveLength(1);
    expect(items[0]!.relevance).toEqual({ agt_seo: 1 });
  });

  it("a web page watcher is silent on its first run (baseline) and on date-only edits", async () => {
    const url = "https://developers.google.com/search/docs/essentials/spam-policies";
    let page = "page-v1.html";
    const { svc, model } = setup({ handler, routes: { [url]: () => ({ body: fixture(page), contentType: "text/html" }) } });
    svc.upsertWatcher(watcher({ id: "w_page", kind: "web-page", target: url }));
    expect(await svc.runWatcher("w_page")).toEqual([]);
    page = "page-v2-date.html";
    expect(await svc.runWatcher("w_page")).toEqual([]);
    expect(model.calls).toHaveLength(0);
    page = "page-v3-change.html";
    const [change] = await svc.runWatcher("w_page");
    expect(change!.url).toBe(url);
    expect(change!.sourceKind).toBe("web-page");
    expect(change!.trust).toBe("unverified");
    expect(await svc.runWatcher("w_page")).toEqual([]);
  });

  it("treats configured official hosts as official", async () => {
    const url = "https://developers.google.com/search/docs/essentials/spam-policies";
    let page = "page-v1.html";
    const { svc } = setup({ handler, officialHosts: ["developers.google.com"], routes: { [url]: () => ({ body: fixture(page), contentType: "text/html" }) } });
    svc.upsertWatcher(watcher({ id: "w_page", kind: "web-page", target: url }));
    await svc.runWatcher("w_page");
    page = "page-v3-change.html";
    const [change] = await svc.runWatcher("w_page");
    expect(change!.trust).toBe("official");
  });

  it("rejects invalid watchers and unknown ids", async () => {
    const { svc } = setup();
    expect(() => svc.upsertWatcher(watcher({ id: "w_bad", kind: "rss", target: "not a url" }))).toThrow();
    expect(() => svc.upsertWatcher(watcher({ id: "w_bad2", kind: "github", target: "just-a-name" }))).toThrow();
    await expect(svc.runWatcher("nope")).rejects.toThrow(/Unknown watcher/);
  });

  it("publishes knowledge.added for each stored item with the agents it matters to", async () => {
    const events = fakeEvents();
    const { svc } = setup({ handler, routes: redditRoutes, agents: fakeAgents([seo, cal]), events: events.bus });
    svc.upsertWatcher(redditWatcher);
    const items = await svc.runWatcher("w_reddit");
    expect(events.of("knowledge.added")).toEqual(items.map((i) => ({ type: "knowledge.added", data: { itemId: i.id, watcherId: "w_reddit", agentIds: ["agt_seo"] } })));
    await svc.runWatcher("w_reddit");
    expect(events.of("knowledge.added")).toHaveLength(items.length);
  });

  it("the watcher's own trust sets the starting level; sourceTrust keeps it when confirmations raise trust", async () => {
    const { svc } = setup({ handler, routes: { ...redditRoutes, ...googleRoutes }, agents: fakeAgents([seo]), embed: true, limits: { similarityThreshold: 0.2 } });
    svc.upsertWatcher({ ...redditWatcher, trust: "unverified" });
    svc.upsertWatcher(watcher({ id: "w_google", kind: "google-updates", target: "", agentIds: ["agt_seo"] }));
    const community = await svc.runWatcher("w_reddit");
    expect(community.every((i) => i.trust === "unverified" && i.sourceTrust === "unverified")).toBe(true);
    await svc.runWatcher("w_google");
    const spamPost = svc.get(community.find((i) => i.title.startsWith("December spam update"))!.id)!;
    expect(spamPost).toMatchObject({ trust: "official", sourceTrust: "unverified" });
  });

  it("google-updates: a failing feed does not drop the other feed; it is retried next run", async () => {
    let statusUp = false;
    const events = fakeEvents();
    const { svc, model } = setup({
      handler,
      agents: fakeAgents([seo]),
      events: events.bus,
      routes: {
        [GOOGLE_UPDATE_FEEDS[0]!]: { body: fixture("google-search-blog.xml") },
        [GOOGLE_UPDATE_FEEDS[1]!]: () => (statusUp ? { body: fixture("google-status.atom") } : { status: 503, body: "" }),
      },
    });
    svc.upsertWatcher(watcher({ id: "w_google", kind: "google-updates", target: "default" }));
    const first = await svc.runWatcher("w_google");
    expect(first.map((i) => i.title)).toEqual(["Deeper insights into your Search generative AI and property group performance in Search Console"]);
    expect(events.of("system")).toEqual([{ type: "system", data: { level: "warn", message: expect.stringContaining("status.search.google.com") } }]);
    statusUp = true;
    const second = await svc.runWatcher("w_google");
    expect(second.map((i) => i.title)).toEqual(["UPDATE: December 2026 spam update"]);
    expect(model.named("knowledge_relevance")).toHaveLength(2);
  });

  it("google-updates: when every feed fails the run fails", async () => {
    const { svc } = setup({ handler, agents: fakeAgents([seo]), routes: { [GOOGLE_UPDATE_FEEDS[0]!]: { status: 500, body: "" }, [GOOGLE_UPDATE_FEEDS[1]!]: { status: 503, body: "" } } });
    svc.upsertWatcher(watcher({ id: "w_google", kind: "google-updates", target: "" }));
    await expect(svc.runWatcher("w_google")).rejects.toThrow(/All feeds failed/);
  });

  it("a contradiction by an equally trusted independent source lowers trust and is recorded on both items", async () => {
    const contradict: ModelHandler = (name, input, req) =>
      name === "knowledge_confirmations" ? { pairs: input.pairs.map((p: { p: number }) => ({ p: p.p, relation: "contradicts" })) } : handler(name, input, req);
    const forum = `<rss><channel><title>Forum</title><item><title>December spam update was rolled back</title><link>https://forum.example/t/1</link><description>Several members report the December spam update was rolled back and scaled AI pages recovered.</description></item></channel></rss>`;
    const { svc } = setup({ handler: contradict, routes: { ...redditRoutes, "https://forum.example/latest.rss": { body: forum } }, agents: fakeAgents([seo]), limits: { lexicalThreshold: 0.1 } });
    svc.upsertWatcher(redditWatcher);
    svc.upsertWatcher(watcher({ id: "w_forum", kind: "forum", target: "https://forum.example/latest.rss", agentIds: ["agt_seo"] }));
    const reddit = await svc.runWatcher("w_reddit");
    const spamPost = reddit.find((i) => i.title.startsWith("December spam update"))!;
    const [forumPost] = await svc.runWatcher("w_forum");
    expect(forumPost!.trust).toBe("unverified");
    expect(svc.get(spamPost.id)!.trust).toBe("unverified");
    const [hit] = await svc.searchDetailed("spam update scaled", "agt_seo", 1);
    expect(hit!.disputes).toBeGreaterThan(0);
  });

  it("official knowledge contradicted by a community post keeps its trust (the dispute is only recorded)", async () => {
    const contradict: ModelHandler = (name, input, req) =>
      name === "knowledge_confirmations" ? { pairs: input.pairs.map((p: { p: number }) => ({ p: p.p, relation: "contradicts" })) } : handler(name, input, req);
    const { svc } = setup({ handler: contradict, routes: { ...redditRoutes, ...googleRoutes }, agents: fakeAgents([seo]), embed: true, limits: { similarityThreshold: 0.2 } });
    svc.upsertWatcher(watcher({ id: "w_google", kind: "google-updates", target: "", agentIds: ["agt_seo"] }));
    svc.upsertWatcher(redditWatcher);
    const official = await svc.runWatcher("w_google");
    await svc.runWatcher("w_reddit");
    for (const it of official) expect(svc.get(it.id)!.trust).toBe("official");
  });

  it("with a registry but no enabled agent, a run makes no model call and stores nothing", async () => {
    const { svc, model } = setup({ handler, routes: redditRoutes, agents: fakeAgents([{ ...seo, enabled: false }]) });
    svc.upsertWatcher({ ...redditWatcher, agentIds: [] });
    expect(await svc.runWatcher("w_reddit")).toEqual([]);
    svc.upsertWatcher(redditWatcher);
    expect(await svc.runWatcher("w_reddit")).toEqual([]);
    expect(model.calls).toHaveLength(0);
    expect(svc.watchers()[0]!.lastRunAt).toBeDefined();
  });

  it("stores the embedding model with the vectors and re-embeds items of an older model in a later run", async () => {
    let embedModel = "fake:embed-a";
    const { svc, db, model } = setup({ handler, routes: { ...redditRoutes, ...googleRoutes }, agents: fakeAgents([seo]), embed: true, embedModel: () => embedModel });
    svc.upsertWatcher(redditWatcher);
    svc.upsertWatcher(watcher({ id: "w_google", kind: "google-updates", target: "", agentIds: ["agt_seo"] }));
    await svc.runWatcher("w_reddit");
    const models = () => db.all<{ m: string }>("SELECT embedding_model AS m FROM knowledge_items ORDER BY m").map((r) => r.m);
    expect(models()).toEqual(["fake:embed-a", "fake:embed-a"]);
    expect(model.embeds.every((e) => e.kind === "passage")).toBe(true);
    embedModel = "fake:embed-b";
    await svc.runWatcher("w_google");
    expect(new Set(models())).toEqual(new Set(["fake:embed-b"]));
  });
});
