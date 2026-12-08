import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseFeed, pageText } from "../src/index.ts";
import type { EmailSource, FetchLike } from "../src/index.ts";
import { makeEnv, routine, tempDir, until } from "./helpers.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

function fakeFetch(pages: Record<string, string | Error>): FetchLike & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    const body = pages[url];
    if (body instanceof Error) throw body;
    if (body === undefined) return { ok: false, status: 404, text: async () => "" };
    return { ok: true, status: 200, text: async () => body };
  }) as FetchLike & { calls: string[] };
  f.calls = calls;
  return f;
}

const rss = (items: string[]) =>
  `<?xml version="1.0"?><rss><channel><title>Blog</title>${items
    .map((i) => `<item><title><![CDATA[${i} & more]]></title><link>https://blog.example/${i}</link><guid>${i}</guid></item>`)
    .join("")}</channel></rss>`;

describe("feed parsing", () => {
  it("reads RSS items with CDATA and entities", () => {
    expect(parseFeed(rss(["a"]))).toEqual([{ id: "a", title: "a & more", link: "https://blog.example/a" }]);
  });

  it("reads Atom entries with href links", () => {
    const atom = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>Release 2.0</title><link href="https://x.example/r2"/><id>tag:x,2026:r2</id><updated>2026-12-01T00:00:00Z</updated></entry></feed>`;
    expect(parseFeed(atom)).toEqual([{ id: "tag:x,2026:r2", title: "Release 2.0", link: "https://x.example/r2", published: "2026-12-01T00:00:00Z" }]);
  });

  it("parses a hostile feed full of unclosed items in linear time", () => {
    const started = Date.now();
    expect(parseFeed("<item>".repeat(300_000) + rss(["ok"]).replace("<item>", "<entry>").replace("</item>", "</entry>"))).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("extracts page text, optionally by selector, without scripts", () => {
    const html = `<html><body><script>var a = 1</script><div class="price">€ 1.900</div><p>Other</p></body></html>`;
    expect(pageText(html)).toBe("€ 1.900\nOther");
    expect(pageText(html, ".price")).toBe("€ 1.900");
  });
});

describe("polling triggers", () => {
  it("feed: the first poll only sets a baseline; new items fire one run", async () => {
    const pages: Record<string, string> = { "https://blog.example/feed": rss(["a", "b"]) };
    const fetch = fakeFetch(pages);
    const { scheduler, clock } = makeEnv({ deps: { fetch }, options: { pollMinutes: 15 } });
    scheduler.upsertRoutine(routine({ id: "rtn_feed", trigger: { kind: "feed", url: "https://blog.example/feed" } }));
    await scheduler.tick();
    expect(fetch.calls).toHaveLength(1);
    expect(scheduler.jobs({ routineId: "rtn_feed" })).toHaveLength(0);

    await scheduler.tick();
    expect(fetch.calls).toHaveLength(1);

    clock.advance(15 * 60_000);
    await scheduler.tick();
    expect(scheduler.jobs({ routineId: "rtn_feed" })).toHaveLength(0);

    pages["https://blog.example/feed"] = rss(["c", "a", "b"]);
    clock.advance(15 * 60_000);
    await scheduler.tick();
    const jobs = scheduler.jobs({ routineId: "rtn_feed" });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload.event).toMatchObject({ items: [{ id: "c" }] });
    expect(jobs[0]!.payload.eventSource).toBe("feed:https://blog.example/feed");
  });

  it("page-change: unchanged pages stay quiet; a change fires with the changed lines", async () => {
    const url = "https://shop.example/product";
    const pages: Record<string, string> = { [url]: `<body><nav>Menu</nav><span id="price">€ 99</span></body>` };
    const { scheduler, clock } = makeEnv({ deps: { fetch: fakeFetch(pages) } });
    scheduler.upsertRoutine(routine({ id: "rtn_page", trigger: { kind: "page-change", url, selector: "#price" } }));
    await scheduler.tick();
    pages[url] = `<body><nav>Menu changed</nav><span id="price">€ 99</span></body>`;
    clock.advance(15 * 60_000);
    await scheduler.tick();
    expect(scheduler.jobs({ routineId: "rtn_page" })).toHaveLength(0);

    pages[url] = `<body><nav>Menu</nav><span id="price">€ 89</span></body>`;
    clock.advance(15 * 60_000);
    await scheduler.tick();
    const jobs = scheduler.jobs({ routineId: "rtn_page" });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload.event).toMatchObject({ added: ["€ 89"], removed: ["€ 99"], selector: "#price" });
  });

  it("email: uses the injected source with a cursor and a baseline", async () => {
    const polls: (string | undefined)[] = [];
    let batch = [{ id: "m1", from: "a@b.c", subject: "old" }];
    const email: EmailSource = {
      async poll(_filter, cursor) {
        polls.push(cursor);
        const out = { messages: batch, cursor: `c${polls.length}` };
        batch = [];
        return out;
      },
    };
    const { scheduler, clock } = makeEnv({ deps: { email } });
    scheduler.upsertRoutine(routine({ id: "rtn_mail", trigger: { kind: "email", filter: "from:klant" } }));
    await scheduler.tick();
    expect(scheduler.jobs({ routineId: "rtn_mail" })).toHaveLength(0);
    batch = [{ id: "m2", from: "klant@x.nl", subject: "Offerte" }];
    clock.advance(15 * 60_000);
    await scheduler.tick();
    expect(polls).toEqual([undefined, "c1"]);
    expect(scheduler.jobs({ routineId: "rtn_mail" })[0]!.payload.event).toMatchObject({ messages: [{ id: "m2" }] });
  });

  it("an email source that never answers does not hang stop()", async () => {
    const email: EmailSource = { poll: () => new Promise(() => {}) };
    const { scheduler } = makeEnv({ deps: { email } });
    scheduler.upsertRoutine(routine({ id: "rtn_mail", trigger: { kind: "email", filter: "x" } }));
    scheduler.start();
    const stopped = await Promise.race([scheduler.stop().then(() => true), new Promise((r) => setTimeout(() => r(false), 2000))]);
    expect(stopped).toBe(true);
  });

  it("polling still works after stop() and start() in the same process", async () => {
    const url = "https://blog.example/feed";
    const pages: Record<string, string> = { [url]: rss(["a"]) };
    const plain = fakeFetch(pages);
    const fetch: FetchLike = async (u, init) => {
      if (init?.signal?.aborted) throw new Error("aborted");
      return plain(u, init);
    };
    const { scheduler, clock } = makeEnv({ deps: { fetch } });
    scheduler.upsertRoutine(routine({ id: "rtn_feed", trigger: { kind: "feed", url } }));
    scheduler.start();
    await scheduler.idle();
    await scheduler.stop();
    pages[url] = rss(["b", "a"]);
    clock.advance(15 * 60_000);
    scheduler.start();
    cleanups.push(() => void scheduler.stop());
    await scheduler.idle();
    expect(scheduler.jobs({ routineId: "rtn_feed" })).toHaveLength(1);
  });

  it("backs off after errors and reports once in the summary after 3 failures", async () => {
    const url = "https://down.example/feed";
    const { scheduler, clock, notifications } = makeEnv({ deps: { fetch: fakeFetch({ [url]: new Error("ECONNREFUSED") }) } });
    scheduler.upsertRoutine(routine({ id: "rtn_down", trigger: { kind: "feed", url } }));
    for (let i = 0; i < 4; i++) {
      await scheduler.tick();
      clock.advance(5 * 3_600_000);
    }
    const lines = scheduler.summary("2026-12-01T00:00:00.000Z", "2026-12-31T00:00:00.000Z");
    expect(lines.filter((l) => l.kind === "watch-error")).toHaveLength(1);
    expect(notifications).toHaveLength(1);
    expect(notifications[0]).toMatchObject({ reason: "info", priority: "low" });
  });
});

describe("folder trigger", () => {
  it("detects changes made while TeamBot was not running", async () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    writeFileSync(join(dir, "a.txt"), "one");
    const first = makeEnv();
    first.scheduler.upsertRoutine(routine({ id: "rtn_dir", trigger: { kind: "folder", path: dir } }));
    first.scheduler.start();
    await first.scheduler.stop();
    expect(first.scheduler.jobs({ routineId: "rtn_dir" })).toHaveLength(0);

    writeFileSync(join(dir, "b.txt"), "two");
    const second = makeEnv({ db: first.db });
    second.scheduler.start();
    await second.scheduler.stop();
    const jobs = second.scheduler.jobs({ routineId: "rtn_dir" });
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.payload.event).toMatchObject({ changes: [{ file: "b.txt", change: "added" }], whileOffline: true });
  });

  it("fires on live changes after a debounce", async () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const { scheduler } = makeEnv({ options: { folderDebounceMs: 50 } });
    scheduler.upsertRoutine(routine({ id: "rtn_live", trigger: { kind: "folder", path: dir } }));
    scheduler.start();
    cleanups.push(() => void scheduler.stop());
    writeFileSync(join(dir, "new.csv"), "x");
    const later = new Date(Date.now() + 5000);
    utimesSync(join(dir, "new.csv"), later, later);
    await until(() => scheduler.jobs({ routineId: "rtn_live" }).length > 0);
    expect(scheduler.jobs({ routineId: "rtn_live" })[0]!.payload.event).toMatchObject({ changes: [{ file: "new.csv", change: "added" }] });
  });

  it("a folder that does not exist yet is retried and watched once it appears", async () => {
    const { dir, cleanup } = tempDir();
    cleanups.push(cleanup);
    const target = join(dir, "inbox");
    const { scheduler, clock } = makeEnv({ options: { folderDebounceMs: 50 } });
    scheduler.upsertRoutine(routine({ id: "rtn_later", trigger: { kind: "folder", path: target } }));
    scheduler.start();
    cleanups.push(() => void scheduler.stop());
    mkdirSync(target);
    clock.advance(31 * 60_000);
    await scheduler.tick();
    writeFileSync(join(target, "order.csv"), "x");
    const later = new Date(Date.now() + 5000);
    utimesSync(join(target, "order.csv"), later, later);
    await until(() => scheduler.jobs({ routineId: "rtn_later" }).length > 0);
  });
});
