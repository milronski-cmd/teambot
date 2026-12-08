import { describe, expect, it } from "vitest";
import type { KnowledgeItem } from "@teambot/contracts";
import { createStore } from "../src/store.ts";
import { applyConfirmation, initialTrust, trustWeight } from "../src/trust.ts";
import { bowEmbed, setup } from "./helpers.ts";

const base = (over: Partial<KnowledgeItem> & Pick<KnowledgeItem, "id" | "url" | "title">): KnowledgeItem => ({
  summary: over.title,
  sourceKind: "rss",
  trust: "unverified",
  confirmations: [],
  relevance: {},
  fetchedAt: "2026-12-08T10:00:00.000Z",
  contentHash: over.id.padEnd(64, "0"),
  ...over,
});

describe("trust rules", () => {
  it("starting levels: community sources are community, not zero", () => {
    expect(initialTrust("reddit", "https://www.reddit.com/r/SEO/x", [])).toBe("community");
    expect(initialTrust("hackernews", "https://news.ycombinator.com/item?id=1", [])).toBe("community");
    expect(initialTrust("github", "https://github.com/a/b", [])).toBe("community");
    expect(initialTrust("google-updates", "https://status.search.google.com/x", [])).toBe("official");
    expect(initialTrust("rss", "https://blog.example/x", [])).toBe("unverified");
    expect(initialTrust("rss", "https://developers.google.com/x", ["developers.google.com"])).toBe("official");
    expect(initialTrust("github", "https://github.com/a/b/releases/v1", [], "official")).toBe("official");
  });

  it("only independent sites confirm; trust rises with the confirming source", () => {
    const item = base({ id: "kno_a", url: "https://www.reddit.com/r/SEO/a", title: "A", sourceKind: "reddit", trust: "community" });
    expect(applyConfirmation(item, { url: "https://old.reddit.com/r/SEO/b", trust: "community", at: "t" })).toBeUndefined();
    const byBlog = applyConfirmation(item, { url: "https://blog.example/x", trust: "unverified", at: "t" })!;
    expect(byBlog.trust).toBe("community");
    expect(applyConfirmation(byBlog, { url: "https://blog.example/other", trust: "community", at: "t" })).toBeUndefined();
    const byGoogle = applyConfirmation(byBlog, { url: "https://developers.google.com/x", trust: "official", at: "t" })!;
    expect(byGoogle.trust).toBe("official");
    expect(byGoogle.confirmations).toHaveLength(2);
    const unverified = base({ id: "kno_b", url: "https://blog.example/x", title: "B" });
    expect(applyConfirmation(unverified, { url: "https://www.reddit.com/r/x", trust: "community", at: "t" })!.trust).toBe("community");
  });

  it("community weighs the same as official in search; confirmations and own results add weight", () => {
    const c = base({ id: "kno_c", url: "https://reddit.com/x", title: "C", trust: "community" });
    const o = base({ id: "kno_o", url: "https://google.com/x", title: "O", trust: "official" });
    expect(trustWeight(c)).toBe(trustWeight(o));
    expect(trustWeight({ ...c, confirmations: [{ url: "https://a.example", at: "t" }] })).toBeGreaterThan(trustWeight(o));
    expect(trustWeight({ ...c, trust: "own-result" })).toBeGreaterThan(trustWeight(o));
    expect(trustWeight({ ...c, trust: "unverified" })).toBeLessThan(trustWeight(o));
  });
});

describe("search", () => {
  function seeded(embed = false) {
    const ctx = setup({ embed });
    const store = createStore(ctx.db);
    const put = (it: KnowledgeItem) => store.insertItem(it, undefined, embed ? bowEmbed(`${it.title}\n${it.summary}`) : undefined);
    put(base({ id: "kno_off", url: "https://developers.google.com/a", title: "Spam update rolling out", summary: "Google announces the December spam update.", trust: "official", relevance: { agt_seo: 0.6 }, fetchedAt: "2026-12-08T09:00:00.000Z" }));
    put(base({ id: "kno_red", url: "https://www.reddit.com/r/SEO/b", title: "Spam update hit our AI pages", summary: "A Reddit user reports AI pages lost impressions after the spam update.", sourceKind: "reddit", trust: "community", relevance: { agt_seo: 0.95 }, fetchedAt: "2026-12-08T10:00:00.000Z" }));
    put(base({ id: "kno_cal", url: "https://calendar.example/c", title: "Calendar sync fixed", summary: "Calendar sync bug fixed.", relevance: { agt_cal: 0.9 }, fetchedAt: "2026-12-08T11:00:00.000Z" }));
    put(base({ id: "kno_all", url: "https://news.example/d", title: "General spam news", summary: "Spam is everywhere.", fetchedAt: "2026-12-08T08:00:00.000Z" }));
    return ctx;
  }

  it("ranks a more relevant community item above a less relevant official one", async () => {
    const { svc } = seeded();
    const hits = await svc.search("spam update", "agt_seo");
    expect(hits.map((h) => h.id).slice(0, 2)).toEqual(["kno_red", "kno_off"]);
  });

  it("filters by agent relevance but keeps general items; empty query lists newest first", async () => {
    const { svc } = seeded();
    expect((await svc.search("calendar", "agt_seo")).map((h) => h.id)).toEqual([]);
    expect((await svc.search("calendar", "agt_cal")).map((h) => h.id)).toEqual(["kno_cal"]);
    expect((await svc.search("", "agt_cal")).map((h) => h.id)).toEqual(["kno_cal", "kno_all"]);
    expect((await svc.search("")).map((h) => h.id)).toEqual(["kno_cal", "kno_red", "kno_off", "kno_all"]);
    expect(await svc.search("spam", undefined, 1)).toHaveLength(1);
  });

  it("uses embeddings when available and survives FTS syntax in the query", async () => {
    const { svc } = seeded(true);
    expect((await svc.search('"spam" OR update* AND (', "agt_seo")).length).toBeGreaterThan(0);
    expect((await svc.search("AI pages impressions")).map((h) => h.id)[0]).toBe("kno_red");
  });

  it("own results confirm knowledge and raise it to own-result", async () => {
    const { svc } = seeded();
    const after = svc.recordOwnResult("kno_red", "chg_123")!;
    expect(after.trust).toBe("own-result");
    expect(after.confirmations).toEqual([{ url: "chg_123", at: "2026-12-08T18:00:00.000Z" }]);
    expect(svc.confirm("kno_missing", { url: "https://x.example", trust: "official" })).toBeUndefined();
  });
});
