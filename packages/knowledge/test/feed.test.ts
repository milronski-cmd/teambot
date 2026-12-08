import { describe, expect, it } from "vitest";
import { parseFeed } from "../src/feed.ts";
import { htmlToText, markdownToText, pageToText, urlKey, siteOf } from "../src/text.ts";
import { fixture } from "./helpers.ts";

describe("parseFeed", () => {
  it("reads the recorded Google Search Central RSS feed", () => {
    const feed = parseFeed(fixture("google-search-blog.xml"));
    expect(feed.title).toBe("Google Search Central Blog");
    expect(feed.entries).toHaveLength(3);
    const first = feed.entries[0]!;
    expect(first.title).toBe("How to be heard within the AI search conversation");
    expect(first.url).toBe("https://developers.google.com/search/blog/2026/12/the-ai-search-conversation");
    expect(first.publishedAt).toMatch(/^2026-12-/);
    expect(first.text).toContain("AI Overviews");
    expect(first.text).not.toMatch(/<p>|CDATA|&#39;/);
  });

  it("reads the recorded Search Status Dashboard Atom feed with escaped HTML", () => {
    const feed = parseFeed(fixture("google-status.atom"));
    expect(feed.entries).toHaveLength(1);
    const e = feed.entries[0]!;
    expect(e.title).toBe("UPDATE: December 2026 spam update");
    expect(e.url).toBe("https://status.search.google.com/incidents/heo3hA3QQ3rnMjqxFW5z");
    expect(e.text).toContain("Released the December 2026 spam update");
    expect(e.text).not.toContain("<strong>");
    expect(e.publishedAt).toBe("2026-12-08T08:29:34.000Z");
  });

  it("reads a YouTube channel feed (media:description)", () => {
    const feed = parseFeed(fixture("youtube-channel.xml"));
    expect(feed.entries.length).toBe(2);
    expect(feed.entries[0]!.url).toMatch(/^https:\/\/www\.youtube\.com\/watch\?v=/);
    expect(feed.entries[0]!.text.length).toBeGreaterThan(20);
  });

  it("reads RSS 1.0 (RDF) and Atom author names", () => {
    const rdf = `<?xml version="1.0"?><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <channel rdf:about="https://ex.org/"><title>Ex</title></channel>
      <item rdf:about="https://ex.org/a"><title>A &amp; B</title><description>Hello &lt;b&gt;world&lt;/b&gt;</description><dc:date>2026-12-01T10:00:00Z</dc:date><dc:creator>Jan</dc:creator></item>
    </rdf:RDF>`;
    const feed = parseFeed(rdf);
    expect(feed.entries[0]).toMatchObject({ title: "A & B", url: "https://ex.org/a", text: "Hello world", author: "Jan", publishedAt: "2026-12-01T10:00:00.000Z" });
    const reddit = parseFeed(fixture("reddit-new.rss"));
    expect(reddit.entries[0]!.author).toBe("/u/example_user");
    expect(reddit.entries[0]!.url).toContain("/r/SEO/comments/1pz0001/");
  });

  it("keeps CDATA content that contains markup-like text intact", () => {
    const xml = `<rss><channel><title>T</title><item><title>X</title><link>https://ex.org/x</link><description><![CDATA[<p>uses </item> literally</p>]]></description></item></channel></rss>`;
    const feed = parseFeed(xml);
    expect(feed.entries).toHaveLength(1);
    expect(feed.entries[0]!.text).toContain("literally");
  });
});

describe("text helpers", () => {
  it("strips scripts, styles and page chrome", () => {
    const page = pageToText(fixture("page-v1.html"));
    expect(page.title).toBe("Spam policies for Google web search");
    expect(page.text).toContain("Scaled content abuse");
    expect(page.text).not.toContain("window.x");
    expect(page.text).not.toContain("Home");
    expect(htmlToText("a&nbsp;b &#x27;c&#39;")).toBe("a b 'c'");
  });

  it("drops comments and hidden elements; an unclosed script runs to the end, as in a browser", () => {
    expect(htmlToText("<p>a</p><script>bad()</script><p>b <!-- hidden --> c</p>")).toBe("a\nb c");
    expect(htmlToText("ok<SCRIPT type=x>never closed <p>secret</p>")).toBe("ok");
    expect(markdownToText("Use `x` and [the docs](https://ex.org/a \"t\").\n```\ncode\n```\n![img](i.png) done")).toBe("Use x and the docs.\ndone");
  });

  it("stays linear on hostile markup (unclosed tags, '<' without '>')", () => {
    const started = performance.now();
    htmlToText("<a".repeat(400_000));
    htmlToText("<script ".repeat(200_000));
    htmlToText("<!--".repeat(200_000));
    pageToText("<body>" + "<title><header>".repeat(100_000));
    parseFeed(`<rss>${"<item><title><![CDATA[".repeat(100_000)}`);
    parseFeed(`<feed><entry>${"<link ".repeat(200_000)}</entry></feed>`);
    markdownToText("```[a](![".repeat(100_000));
    expect(performance.now() - started).toBeLessThan(3000);
  });

  it("normalizes URLs and sites for dedupe and independence", () => {
    expect(urlKey("https://www.Example.com/a/?utm_source=x&id=3#top")).toBe("https://example.com/a/?id=3");
    expect(siteOf("https://old.reddit.com/r/SEO")).toBe("reddit.com");
    expect(siteOf("https://news.bbc.co.uk/x")).toBe("bbc.co.uk");
  });
});
