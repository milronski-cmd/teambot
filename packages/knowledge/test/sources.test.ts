import { describe, expect, it } from "vitest";
import { createHttpClient, HttpError, USER_AGENT } from "../src/http.ts";
import { adapters, GOOGLE_UPDATE_FEEDS, hackerNewsUrl, paragraphDiff, redditUrls, youtubeFeedUrl } from "../src/sources.ts";
import type { Snapshot, SourceContext } from "../src/types.ts";
import { REDDIT_TOKEN_URL } from "../src/credentials.ts";
import { fakeEvents, fakeFetch, fakeLookup, fakeVault, fixture, login, setup, watcher, type Route } from "./helpers.ts";

function ctxFor(routes: Record<string, Route | (() => Route)>, token?: string, redditToken?: () => Promise<string | undefined>) {
  const ff = fakeFetch(routes);
  const snaps = new Map<string, Snapshot>();
  const ctx: SourceContext = {
    http: createHttpClient({ fetch: ff.fn, network: { lookup: fakeLookup() } }),
    now: () => new Date("2026-12-08T18:00:00Z"),
    githubToken: async () => token,
    redditToken: redditToken ?? (async () => undefined),
    snapshot: { get: (id) => snaps.get(id), put: (id, s) => void snaps.set(id, s) },
  };
  return { ctx, calls: ff.calls, snaps };
}

describe("http client", () => {
  it("sends the neutral TeamBot/5 user agent and rejects non-2xx", async () => {
    const { ctx, calls } = ctxFor({ "https://ex.org/ok": { body: "hi" }, "https://ex.org/missing": { status: 404, body: "no" } });
    expect((await ctx.http.getText("https://ex.org/ok")).text).toBe("hi");
    expect(calls[0]!.headers["user-agent"]).toBe(USER_AGENT);
    expect(USER_AGENT).toBe("TeamBot/5");
    await expect(ctx.http.getText("https://ex.org/missing")).rejects.toMatchObject({ status: 404 });
    await expect(ctx.http.getText("file:///etc/passwd")).rejects.toBeInstanceOf(HttpError);
  });

  it("times out", async () => {
    const slow = (_url: string, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    const http = createHttpClient({ fetch: slow, timeoutMs: 20, network: { lookup: fakeLookup() } });
    await expect(http.getText("https://ex.org/slow")).rejects.toThrow(/aborted/);
  });

  it("caps the body size", async () => {
    const { ctx } = ctxFor({ "https://ex.org/big": { body: "x".repeat(5000) } });
    const r = await ctx.http.getText("https://ex.org/big", { maxBytes: 1000 });
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBe(1000);
  });
});

describe("reddit", () => {
  const w = watcher({ id: "w_reddit", kind: "reddit", target: "r/SEO" });

  it("builds subreddit, subreddit search and global search URLs", () => {
    expect(redditUrls(w).json).toBe("https://www.reddit.com/r/SEO/new.json?limit=50&raw_json=1");
    expect(redditUrls({ ...w, query: "core update" }).json).toBe("https://www.reddit.com/r/SEO/search.json?q=core%20update&sort=new&limit=50&restrict_sr=1&raw_json=1");
    expect(redditUrls({ ...w, target: "", query: "core update" }).rss).toBe("https://www.reddit.com/search.rss?q=core%20update&sort=new&limit=50&raw_json=1");
    expect(redditUrls(w).oauth).toBe("https://oauth.reddit.com/r/SEO/new?limit=50&raw_json=1");
    expect(() => redditUrls({ ...w, target: "" })).toThrow();
  });

  it("reads the listing JSON as community posts with permalink and stats", async () => {
    const { ctx } = ctxFor({ [redditUrls(w).json]: { body: fixture("reddit-new.json"), contentType: "application/json" } });
    const { entries } = await adapters.reddit(w, ctx);
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({
      key: "reddit:t3_1pz0001",
      url: "https://www.reddit.com/r/SEO/comments/1pz0001/december_spam_update_scaled_ai_pages_lost_3040/",
      sourceKind: "reddit",
    });
    expect(entries[0]!.content).toContain("87 points");
    expect(entries[2]!.content).toContain("Link: https://example-seo-blog.com/internal-links-case-study");
    expect(entries[0]!.trust).toBeUndefined();
  });

  it("falls back to the RSS endpoint when Reddit refuses anonymous JSON", async () => {
    const urls = redditUrls(w);
    const { ctx, calls } = ctxFor({ [urls.json]: { status: 403, body: "blocked" }, [urls.rss]: { body: fixture("reddit-new.rss") } });
    const { entries } = await adapters.reddit(w, ctx);
    expect(calls.map((c) => c.url)).toEqual([urls.json, urls.rss]);
    expect(entries[0]!.title).toBe("December spam update: scaled AI pages lost 30-40% impressions");
    expect(entries[0]!.content).toContain("lost 30-40% of impressions");
  });
});

describe("reddit app-only OAuth", () => {
  const w = watcher({ id: "w_reddit", kind: "reddit", target: "r/SEO" });
  const urls = redditUrls(w);
  const vault = fakeVault({ lgn_reddit: { clientId: "cid", clientSecret: "csecret" } }, [login("lgn_reddit", "reddit")]);

  it("signs in with the vault credentials, reads the OAuth API and reuses the token until it expires", async () => {
    let tokens = 0;
    const routes = {
      [REDDIT_TOKEN_URL]: () => (tokens++, { body: JSON.stringify({ access_token: `tok_${tokens}`, token_type: "bearer", expires_in: 3600 }), contentType: "application/json" }),
      [urls.oauth]: { body: fixture("reddit-new.json"), contentType: "application/json" },
    };
    const { svc, http, clock } = setup({ routes, vault });
    svc.upsertWatcher(w);
    expect(await svc.runWatcher("w_reddit")).toHaveLength(3);
    const tokenCall = http.calls.find((c) => c.url === REDDIT_TOKEN_URL)!;
    expect(tokenCall.method).toBe("POST");
    expect(tokenCall.body).toBe("grant_type=client_credentials");
    expect(tokenCall.headers.authorization).toBe(`Basic ${Buffer.from("cid:csecret").toString("base64")}`);
    expect(http.calls.find((c) => c.url === urls.oauth)!.headers.authorization).toBe("Bearer tok_1");
    expect(http.calls.some((c) => c.url === urls.json)).toBe(false);

    await svc.runWatcher("w_reddit");
    expect(tokens).toBe(1);
    clock.advance(3600_000);
    await svc.runWatcher("w_reddit");
    expect(tokens).toBe(2);
    expect(http.calls.filter((c) => c.url === urls.oauth).at(-1)!.headers.authorization).toBe("Bearer tok_2");
  });

  it("falls back to the public endpoints with a warning when Reddit refuses the credentials", async () => {
    const events = fakeEvents();
    const routes = {
      [REDDIT_TOKEN_URL]: { status: 401, body: "{}" },
      [urls.json]: { body: fixture("reddit-new.json"), contentType: "application/json" },
    };
    const { svc } = setup({ routes, vault, events: events.bus });
    svc.upsertWatcher(w);
    expect(await svc.runWatcher("w_reddit")).toHaveLength(3);
    expect(events.of("system")).toEqual([{ type: "system", data: { level: "warn", message: expect.stringContaining("Reddit sign-in") } }]);
  });

  it("without credentials it never calls the token endpoint", async () => {
    const { ctx, calls } = ctxFor({ [urls.json]: { body: fixture("reddit-new.json") } });
    expect((await adapters.reddit(w, ctx)).entries).toHaveLength(3);
    expect(calls.map((c) => c.url)).toEqual([urls.json]);
  });
});

describe("github", () => {
  it("reads releases as official first-party notes and sends the vault token", async () => {
    const w = watcher({ id: "w_gh", kind: "github", target: "https://github.com/nodejs/node" });
    const { ctx, calls } = ctxFor({ "https://api.github.com/repos/nodejs/node/releases?per_page=10": { body: fixture("github-releases.json") } }, "ghp_test");
    const { entries } = await adapters.github(w, ctx);
    expect(entries).toHaveLength(3);
    expect(entries[0]!.title).toContain("nodejs/node");
    expect(entries[0]!.trust).toBe("official");
    expect(entries[0]!.content).not.toContain("](https://");
    expect(calls[0]!.headers.authorization).toBe("Bearer ghp_test");
  });

  it("searches repositories as community entries", async () => {
    const w = watcher({ id: "w_ghs", kind: "github", target: "repositories", query: "agent skills" });
    const { ctx } = ctxFor({ "https://api.github.com/search/repositories?q=agent%20skills&sort=updated&order=desc&per_page=30": { body: fixture("github-search-repos.json") } });
    const { entries } = await adapters.github(w, ctx);
    expect(entries.map((e) => e.title)).toContain("usedevanity/skills");
    expect(entries.every((e) => e.trust === undefined)).toBe(true);
  });
});

describe("github trending", () => {
  it("asks the search API for repositories created in the last week, most stars first", async () => {
    const w = watcher({ id: "w_trend", kind: "github", target: "trending", query: "language:typescript seo" });
    const url = `https://api.github.com/search/repositories?q=${encodeURIComponent("created:>=2026-12-01 language:typescript seo")}&sort=stars&order=desc&per_page=30`;
    const { ctx } = ctxFor({ [url]: { body: fixture("github-search-repos.json") } });
    const { entries } = await adapters.github(w, ctx);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[0]!.key).toMatch(/^github-repo:/);
    expect(entries.every((e) => e.sourceKind === "github" && e.trust === undefined)).toBe(true);
  });
});

describe("hacker news", () => {
  it("queries Algolia by date and links stories", async () => {
    const w = watcher({ id: "w_hn", kind: "hackernews", target: "seo" });
    expect(hackerNewsUrl(w)).toBe("https://hn.algolia.com/api/v1/search_by_date?query=seo&tags=story&hitsPerPage=50");
    const { ctx } = ctxFor({ [hackerNewsUrl(w)]: { body: fixture("hn-search.json") } });
    const { entries } = await adapters.hackernews(w, ctx);
    expect(entries).toHaveLength(5);
    expect(entries[0]!.key).toBe("hn:50815784");
    expect(entries[0]!.url).toBe("https://stowaway.live/santa-tracker/");
    expect(entries[0]!.content).toContain("news.ycombinator.com/item?id=50815784");
  });
});

describe("google updates and youtube", () => {
  it("reads both default Google feeds as official", async () => {
    const w = watcher({ id: "w_g", kind: "google-updates", target: "" });
    const { ctx } = ctxFor({ [GOOGLE_UPDATE_FEEDS[0]!]: { body: fixture("google-search-blog.xml") }, [GOOGLE_UPDATE_FEEDS[1]!]: { body: fixture("google-status.atom") } });
    const { entries } = await adapters["google-updates"](w, ctx);
    expect(entries).toHaveLength(4);
    expect(entries.every((e) => e.trust === "official" && e.sourceKind === "google-updates")).toBe(true);
  });

  it("maps channel and playlist ids to feed URLs", () => {
    expect(youtubeFeedUrl("UCWf2ZlNsCGDS89VBF_awNvA")).toBe("https://www.youtube.com/feeds/videos.xml?channel_id=UCWf2ZlNsCGDS89VBF_awNvA");
    expect(youtubeFeedUrl("PLKoqnv2vTMUN")).toContain("playlist_id=");
  });
});

describe("web page change", () => {
  const url = "https://developers.google.com/search/docs/essentials/spam-policies";
  const w = watcher({ id: "w_page", kind: "web-page", target: url });

  it("stores a baseline first, ignores date-only changes, reports real changes", async () => {
    let page = "page-v1.html";
    const { ctx, snaps } = ctxFor({ [url]: () => ({ body: fixture(page), contentType: "text/html" }) });

    const first = await adapters["web-page"](w, ctx);
    expect(first.entries).toEqual([]);
    first.commit?.();
    expect(snaps.get("w_page")?.text).toContain("Scaled content abuse");

    page = "page-v2-date.html";
    const second = await adapters["web-page"](w, ctx);
    expect(second.entries).toEqual([]);
    second.commit?.();

    page = "page-v3-change.html";
    const third = await adapters["web-page"](w, ctx);
    expect(third.entries).toHaveLength(1);
    expect(third.entries[0]!.content).toContain("Added:");
    expect(third.entries[0]!.content).toContain("Site reputation abuse");
    expect(third.entries[0]!.sameUrlMayChange).toBe(true);
  });

  it("paragraphDiff treats digit-only edits of short lines as no change", () => {
    expect(paragraphDiff("a\nUpdated 2026-11-30", "a\nUpdated 2026-12-08")).toEqual({ added: [], removed: [] });
    expect(paragraphDiff("a", "a\nNew rule about links").added).toEqual(["New rule about links"]);
  });
});
