import type { Watcher } from "@teambot/contracts";
import { parseFeed } from "./feed.ts";
import { HttpError } from "./http.ts";
import { clip, markdownToText, htmlToText, normalizeForHash, pageToText, sha256, toIso } from "./text.ts";
import type { RawEntry, SourceContext } from "./types.ts";

export interface SourceResult {
  entries: RawEntry[];
  /** Persist source state (page snapshot) once the entries have been processed. */
  commit?: () => void;
}

export type SourceAdapter = (w: Watcher, ctx: SourceContext) => Promise<SourceResult>;

export const GOOGLE_UPDATE_FEEDS = ["https://developers.google.com/search/blog/feed.xml", "https://status.search.google.com/en/feed.atom"];

const MAX_CONTENT = 4000;

export const adapters: Record<Watcher["kind"], SourceAdapter> = {
  rss: (w, ctx) => feedSource([w.target], w.kind, ctx),
  forum: (w, ctx) => feedSource([w.target], w.kind, ctx),
  newsletter: (w, ctx) => feedSource([w.target], w.kind, ctx),
  "google-updates": (w, ctx) => feedSource(googleFeeds(w.target), w.kind, ctx, "official"),
  youtube: (w, ctx) => feedSource([youtubeFeedUrl(w.target)], w.kind, ctx),
  reddit: redditSource,
  github: githubSource,
  hackernews: hackerNewsSource,
  "web-page": webPageSource,
};

async function feedSource(urls: string[], kind: Watcher["kind"], ctx: SourceContext, trust?: RawEntry["trust"]): Promise<SourceResult> {
  const entries: RawEntry[] = [];
  for (const url of urls) {
    const res = await ctx.http.getText(url, { headers: { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5" }, ...signalOpt(ctx) });
    const feed = parseFeed(res.text);
    for (const e of feed.entries) {
      const entry: RawEntry = { key: `${kind}:${e.id}`, url: e.url || url, title: e.title, content: clip(e.text, MAX_CONTENT), sourceKind: kind };
      if (e.publishedAt) entry.publishedAt = e.publishedAt;
      if (trust) entry.trust = trust;
      entries.push(entry);
    }
  }
  return { entries };
}

function googleFeeds(target: string): string[] {
  const t = target.trim();
  if (t === "" || /^(default|google|search)$/i.test(t)) return GOOGLE_UPDATE_FEEDS;
  return t.split(/[\s,]+/).filter(Boolean);
}

export function youtubeFeedUrl(target: string): string {
  const t = target.trim();
  if (/^https?:\/\//i.test(t)) return t;
  if (/^PL[\w-]+$/.test(t)) return `https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(t)}`;
  return `https://www.youtube.com/feeds/videos.xml?channel_id=${encodeURIComponent(t)}`;
}

function signalOpt(ctx: SourceContext): { signal?: AbortSignal } {
  return ctx.signal ? { signal: ctx.signal } : {};
}

// ── Reddit ────────────────────────────────────────────────────────────────────────────────

export function redditUrls(w: Watcher): { json: string; rss: string } {
  const sub = w.target
    .trim()
    .replace(/^https?:\/\/(?:www\.|old\.)?reddit\.com/i, "")
    .replace(/^\/?r\//i, "")
    .replace(/\/.*$/, "");
  const q = w.query?.trim();
  const global = sub === "" || /^(search|all)$/i.test(sub);
  if (global && !q) throw new Error(`Reddit watcher ${w.id} needs a subreddit or a query`);
  const base = global ? "https://www.reddit.com" : `https://www.reddit.com/r/${encodeURIComponent(sub)}`;
  const build = (ext: string) =>
    q
      ? `${base}/search${ext}?q=${encodeURIComponent(q)}&sort=new&limit=50${global ? "" : "&restrict_sr=1"}&raw_json=1`
      : `${base}/new${ext}?limit=50&raw_json=1`;
  return { json: build(".json"), rss: build(".rss") };
}

interface RedditPost {
  name?: string;
  id?: string;
  title?: string;
  selftext?: string;
  url?: string;
  permalink?: string;
  is_self?: boolean;
  subreddit?: string;
  score?: number;
  num_comments?: number;
  created_utc?: number;
  over_18?: boolean;
}

async function redditSource(w: Watcher, ctx: SourceContext): Promise<SourceResult> {
  const urls = redditUrls(w);
  try {
    const listing = await ctx.http.getJson<{ data?: { children?: { kind?: string; data?: RedditPost }[] } }>(urls.json, signalOpt(ctx));
    const entries: RawEntry[] = [];
    for (const child of listing.data?.children ?? []) {
      const d = child.data;
      if (!d || child.kind !== "t3" || d.over_18 || !d.title || !d.permalink) continue;
      const lines = [
        d.selftext ? clip(d.selftext, MAX_CONTENT) : "",
        !d.is_self && d.url ? `Link: ${d.url}` : "",
        `r/${d.subreddit ?? "?"} · ${d.score ?? 0} points · ${d.num_comments ?? 0} comments`,
      ].filter(Boolean);
      const entry: RawEntry = { key: `reddit:${d.name ?? d.id}`, url: `https://www.reddit.com${d.permalink}`, title: d.title, content: lines.join("\n"), sourceKind: "reddit" };
      const at = toIso(d.created_utc);
      if (at) entry.publishedAt = at;
      entries.push(entry);
    }
    return { entries };
  } catch (err) {
    // Reddit often refuses anonymous JSON (403/429); the RSS endpoint usually still answers.
    if (!(err instanceof HttpError) || (err.status !== 403 && err.status !== 429 && err.status !== 200)) throw err;
    const rss = await ctx.http.getText(urls.rss, { headers: { accept: "application/atom+xml, application/rss+xml, */*;q=0.5" }, ...signalOpt(ctx) });
    const feed = parseFeed(rss.text);
    return {
      entries: feed.entries.map((e) => {
        const entry: RawEntry = { key: `reddit:${e.id}`, url: e.url, title: e.title, content: clip(e.text, MAX_CONTENT), sourceKind: "reddit" };
        if (e.publishedAt) entry.publishedAt = e.publishedAt;
        return entry;
      }),
    };
  }
}

// ── GitHub ────────────────────────────────────────────────────────────────────────────────

export function parseRepo(target: string): { owner: string; repo: string } | undefined {
  const m = /^(?:https?:\/\/github\.com\/)?([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/?#].*)?$/i.exec(target.trim());
  if (!m || !m[1] || !m[2]) return undefined;
  return { owner: m[1], repo: m[2] };
}

interface GhRelease {
  id: number;
  html_url: string;
  tag_name: string;
  name?: string | null;
  body?: string | null;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string | null;
}

interface GhRepo {
  id: number;
  full_name: string;
  html_url: string;
  description?: string | null;
  stargazers_count?: number;
  language?: string | null;
  topics?: string[];
  created_at?: string;
  pushed_at?: string;
}

interface GhIssue {
  id: number;
  html_url: string;
  title: string;
  body?: string | null;
  state?: string;
  comments?: number;
  created_at?: string;
  repository_url?: string;
}

async function githubSource(w: Watcher, ctx: SourceContext): Promise<SourceResult> {
  const token = await ctx.githubToken();
  const headers: Record<string, string> = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" };
  if (token) headers.authorization = `Bearer ${token}`;
  const opts = { headers, ...signalOpt(ctx) };
  const repo = parseRepo(w.target);
  const q = w.query?.trim();

  if (repo && !q) {
    const releases = await ctx.http.getJson<GhRelease[]>(`https://api.github.com/repos/${repo.owner}/${repo.repo}/releases?per_page=10`, opts);
    return {
      entries: releases
        .filter((r) => !r.draft)
        .map((r) => {
          const entry: RawEntry = {
            key: `github-release:${r.id}`,
            url: r.html_url,
            title: `${repo.owner}/${repo.repo} ${r.name || r.tag_name}${r.prerelease ? " (pre-release)" : ""}`,
            content: clip(markdownToText(r.body ?? ""), MAX_CONTENT),
            sourceKind: "github",
            // A project's own release notes are first-party information about that project.
            trust: "official",
          };
          const at = toIso(r.published_at);
          if (at) entry.publishedAt = at;
          return entry;
        }),
    };
  }

  if (!q) throw new Error(`GitHub watcher ${w.id} needs "owner/repo" or a query`);
  if (repo || /^issues$/i.test(w.target.trim())) {
    const query = repo ? `repo:${repo.owner}/${repo.repo} ${q}` : q;
    const res = await ctx.http.getJson<{ items?: GhIssue[] }>(`https://api.github.com/search/issues?q=${encodeURIComponent(query)}&sort=created&order=desc&per_page=30`, opts);
    return {
      entries: (res.items ?? []).map((i) => {
        const entry: RawEntry = {
          key: `github-issue:${i.id}`,
          url: i.html_url,
          title: i.title,
          content: clip([markdownToText(i.body ?? ""), `${i.state ?? ""} · ${i.comments ?? 0} comments`].filter(Boolean).join("\n"), MAX_CONTENT),
          sourceKind: "github",
        };
        const at = toIso(i.created_at);
        if (at) entry.publishedAt = at;
        return entry;
      }),
    };
  }

  const res = await ctx.http.getJson<{ items?: GhRepo[] }>(`https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&sort=updated&order=desc&per_page=30`, opts);
  return {
    entries: (res.items ?? []).map((r) => {
      const entry: RawEntry = {
        key: `github-repo:${r.id}`,
        url: r.html_url,
        title: r.full_name,
        content: [r.description ?? "", r.topics?.length ? `Topics: ${r.topics.join(", ")}` : "", `${r.stargazers_count ?? 0} stars${r.language ? ` · ${r.language}` : ""}`]
          .filter(Boolean)
          .join("\n"),
        sourceKind: "github",
      };
      const at = toIso(r.created_at);
      if (at) entry.publishedAt = at;
      return entry;
    }),
  };
}

// ── Hacker News (Algolia) ─────────────────────────────────────────────────────────────────

interface HnHit {
  objectID: string;
  title?: string | null;
  url?: string | null;
  story_text?: string | null;
  points?: number | null;
  num_comments?: number | null;
  created_at?: string;
}

export function hackerNewsUrl(w: Watcher): string {
  const frontPage = /^front[_-]?page$/i.test(w.target.trim());
  const q = (frontPage ? (w.query ?? "") : (w.query ?? w.target)).trim();
  return `https://hn.algolia.com/api/v1/search_by_date?query=${encodeURIComponent(q)}&tags=${frontPage ? "front_page" : "story"}&hitsPerPage=50`;
}

async function hackerNewsSource(w: Watcher, ctx: SourceContext): Promise<SourceResult> {
  const res = await ctx.http.getJson<{ hits?: HnHit[] }>(hackerNewsUrl(w), signalOpt(ctx));
  return {
    entries: (res.hits ?? [])
      .filter((h) => h.title)
      .map((h) => {
        const discussion = `https://news.ycombinator.com/item?id=${h.objectID}`;
        const entry: RawEntry = {
          key: `hn:${h.objectID}`,
          url: h.url || discussion,
          title: h.title ?? "",
          content: [h.story_text ? clip(htmlToText(h.story_text), MAX_CONTENT) : "", `${h.points ?? 0} points · ${h.num_comments ?? 0} comments · ${discussion}`]
            .filter(Boolean)
            .join("\n"),
          sourceKind: "hackernews",
        };
        const at = toIso(h.created_at);
        if (at) entry.publishedAt = at;
        return entry;
      }),
  };
}

// ── Web page change ───────────────────────────────────────────────────────────────────────

/** Paragraph-level diff. Short lines that differ only in digits (dates, counters) are not a change. */
export function paragraphDiff(oldText: string, newText: string): { added: string[]; removed: string[] } {
  const oldP = oldText.split("\n").filter(Boolean);
  const newP = newText.split("\n").filter(Boolean);
  const oldSet = new Set(oldP);
  const newSet = new Set(newP);
  const added = newP.filter((p) => !oldSet.has(p));
  const removed = oldP.filter((p) => !newSet.has(p));
  const digitless = (s: string) => s.replace(/\d+/g, "#");
  const short = (s: string) => s.length < 80;
  const removedKeys = new Set(removed.filter(short).map(digitless));
  const addedKeys = new Set(added.filter(short).map(digitless));
  return {
    added: added.filter((p) => !(short(p) && removedKeys.has(digitless(p)))),
    removed: removed.filter((p) => !(short(p) && addedKeys.has(digitless(p)))),
  };
}

async function webPageSource(w: Watcher, ctx: SourceContext): Promise<SourceResult> {
  const res = await ctx.http.getText(w.target, { headers: { accept: "text/html, */*;q=0.5" }, ...signalOpt(ctx) });
  const { title, text } = pageToText(res.text);
  const hash = sha256(normalizeForHash(text));
  const prev = ctx.snapshot.get(w.id);
  const commit = () => ctx.snapshot.put(w.id, { hash, text, at: ctx.now().toISOString() });
  if (!prev) return { entries: [], commit };
  if (prev.hash === hash) return { entries: [] };
  const { added, removed } = paragraphDiff(prev.text, text);
  if ([...added, ...removed].join("").length < 20) return { entries: [], commit };
  const content = [added.length ? `Added:\n${added.join("\n")}` : "", removed.length ? `Removed:\n${removed.join("\n")}` : ""].filter(Boolean).join("\n\n");
  return {
    entries: [
      {
        key: `page:${hash}`,
        url: w.target,
        title: title || w.target,
        content: clip(content, MAX_CONTENT),
        sourceKind: "web-page",
        publishedAt: ctx.now().toISOString(),
        sameUrlMayChange: true,
      },
    ],
    commit,
  };
}
