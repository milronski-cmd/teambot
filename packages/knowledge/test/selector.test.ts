import { describe, expect, it } from "vitest";
import { parseSelector, selectHtml } from "../src/selector.ts";
import { adapters } from "../src/sources.ts";
import { createHttpClient } from "../src/http.ts";
import type { SourceContext, Snapshot } from "../src/types.ts";
import { fakeFetch, fakeLookup, setup, watcher } from "./helpers.ts";

const page = (changelog: string, sidebar: string) => `<!doctype html><html><head><title>Product updates</title>
<script>var tpl = "<div class='changelog'>fake</div>";</script></head>
<body>
  <nav class="menu"><a href="/">Home</a></nav>
  <main>
    <div class="hero promo"><p>Try our new plan! Only ${sidebar} today.</p></div>
    <section id="releases" class="changelog list">
      <!-- <div class="entry">commented out</div> -->
      ${changelog}
      <img src="x.png" class="entry">
    </section>
  </main>
  <aside><div class="entry">Sidebar ${sidebar}</div></aside>
</body></html>`;

describe("selector subset", () => {
  it("parses tag, #id, .class, compounds, descendant chains and alternatives", () => {
    expect(parseSelector("section#releases.changelog")).toEqual([[{ tag: "section", id: "releases", classes: ["changelog"] }]]);
    expect(parseSelector("main  .entry, #faq")).toEqual([[{ tag: "main", classes: [] }, { classes: ["entry"] }], [{ id: "faq", classes: [] }]]);
    expect(parseSelector("*.x")).toEqual([[{ classes: ["x"] }]]);
  });

  it("refuses syntax it does not implement instead of matching something else", () => {
    for (const bad of ["", "main > p", "a + b", "li ~ li", "a[href]", "p:first-child", "#a#b", "*", "a,", "div..x", "x".repeat(301)]) {
      expect(() => parseSelector(bad), bad).toThrow(/Unsupported selector/);
    }
  });

  it("selects the inner HTML of matching elements, skipping comments and script text, outermost match only", () => {
    const html = page(`<div class="entry"><p>v2.1 adds <b>exports</b></p><div class="entry nested">inner</div></div><div class="entry">v2.0 fixes</div>`, "X");
    expect(selectHtml(html, parseSelector("#releases .entry"))).toEqual([`<p>v2.1 adds <b>exports</b></p><div class="entry nested">inner</div>`, "v2.0 fixes", ""]);
    expect(selectHtml(html, parseSelector(".changelog")).length).toBe(1);
    expect(selectHtml(html, parseSelector("aside .entry, .hero"))).toEqual(["<p>Try our new plan! Only X today.</p>", "Sidebar X"]);
    expect(selectHtml(html, parseSelector("footer"))).toEqual([]);
  });

  it("is tolerant of unclosed and stray tags", () => {
    expect(selectHtml("<div id=a><p>one<p>two</div><p>after", parseSelector("#a"))).toEqual(["<p>one<p>two"]);
    expect(selectHtml("<div class='x'>open to the end", parseSelector(".x"))).toEqual(["open to the end"]);
    expect(selectHtml("</span><div class=x>a</b>b</div>", parseSelector("div.x"))).toEqual(["a</b>b"]);
  });

  it("stays fast on hostile input", () => {
    const deep = "<div>".repeat(50_000) + "<p class=t>x</p>";
    const t0 = performance.now();
    expect(selectHtml(deep, parseSelector("div .t"))).toEqual(["x"]);
    expect(selectHtml("<a".repeat(100_000), parseSelector(".t"))).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe("web-page watcher with a selector", () => {
  function ctxFor(html: () => string) {
    const url = "https://vendor.example/updates";
    const ff = fakeFetch({ [url]: () => ({ body: html(), contentType: "text/html" }) });
    const snaps = new Map<string, Snapshot>();
    const ctx: SourceContext = {
      http: createHttpClient({ fetch: ff.fn, network: { lookup: fakeLookup() } }),
      now: () => new Date("2026-12-08T18:00:00Z"),
      githubToken: async () => undefined,
      redditToken: async () => undefined,
      snapshot: { get: (id) => snaps.get(id), put: (id, s) => void snaps.set(id, s) },
    };
    return { ctx, url };
  }

  it("compares only the selected part: changing promos and sidebars are not news", async () => {
    let changelog = `<div class="entry">v2.0 fixes the login bug</div>`;
    let promo = "9 euro";
    const { ctx, url } = ctxFor(() => page(changelog, promo));
    const w = watcher({ id: "w_page", kind: "web-page", target: url, query: "#releases .entry" });
    const run = async () => {
      const r = await adapters["web-page"](w, ctx);
      r.commit?.();
      return r.entries;
    };
    expect(await run()).toEqual([]);
    promo = "7 euro, ends at midnight on Friday";
    expect(await run()).toEqual([]);
    changelog = `<div class="entry">v2.1 adds ESM exports and drops Node 18 support</div>${changelog}`;
    const [entry] = await run();
    expect(entry!.title).toBe("Product updates");
    expect(entry!.content).toBe("Added:\nv2.1 adds ESM exports and drops Node 18 support");
  });

  it("fails loudly when the selector no longer matches, instead of reporting an empty page", async () => {
    const { ctx, url } = ctxFor(() => "<html><body><main>Redesigned</main></body></html>");
    await expect(adapters["web-page"](watcher({ id: "w_page", kind: "web-page", target: url, query: "#releases" }), ctx)).rejects.toThrow(/matches nothing/);
  });

  it("validates the selector when the watcher is saved and starts a new baseline when it changes", async () => {
    let n = 0;
    const url = "https://vendor.example/updates";
    const { svc } = setup({ routes: { [url]: () => ({ body: page(`<div class="entry">release ${n++} notes with enough words</div>`, "promo"), contentType: "text/html" }) } });
    expect(() => svc.upsertWatcher(watcher({ id: "w_page", kind: "web-page", target: url, query: "main > section" }))).toThrow(expect.objectContaining({ status: 400 }));
    svc.upsertWatcher(watcher({ id: "w_page", kind: "web-page", target: url, query: ".hero" }));
    expect(await svc.runWatcher("w_page")).toEqual([]);
    svc.upsertWatcher(watcher({ id: "w_page", kind: "web-page", target: url, query: "#releases" }));
    expect(await svc.runWatcher("w_page")).toEqual([]);
  });
});
