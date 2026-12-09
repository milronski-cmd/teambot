import type { Watcher } from "@teambot/contracts";
import { parseFeed } from "./feed.ts";
import { HttpError } from "./http.ts";
import { parseSelector, selectHtml } from "./selector.ts";
import { clip, markdownToText, htmlToText, normalizeForHash, pageToText, sha256, toIso } from "./text.ts";
import type { RawEntry, SourceContext } from "./types.ts";

export interface SourceResult {
  entries: RawEntry[];
  /** Persist source state (page snapshot) once the entries have been processed. */
  commit?: () => void;
  /** Partial failures (one of several feeds, a fallback was used); the run still processes what it got. */
  warnings?: string[];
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

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Each feed is fetched on its own: one failing feed does not drop the entries of the others (they are retried next run). */
async function feedSource(urls: string[], kind: Watcher["kind"], ctx: SourceContext, trust?: RawEntry["trust"]): Promise<SourceResult> {
  const entries: RawEntry[] = [];
  const failures: { url: string; err: unknown }[] = [];
  for (const url of urls) {
    let text: string;
    try {
      text = (await ctx.http.getText(url, { headers: { accept: "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.5" }, ...signalOpt(ctx) })).text;
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      failures.push({ url, err });
      continue;
    }
    for (const e of parseFeed(text).entries) {
      const entry: RawEntry = { key: `${kind}:${e.id}`, url: e.url || url, title: e.title, content: clip(e.text, MAX_CONTENT), sourceKind: kind };
      if (e.publishedAt) entry.publishedAt = e.publishedAt;
      if (trust) entry.trust = trust;
      entries.push(entry);
    }
  }
  if (failures.length > 0 && failures.length === urls.length) {
    if (failures.length === 1) throw failures[0]!.err;
    throw new Error(`All feeds failed: ${failures.map((f) => errorText(f.err)).join("; ")}`, { cause: failures[0]!.err });
  }
  return failures.length === 0 ? { entries } : { entries, warnings: failures.map((f) => `feed ${f.url} failed (${errorText(f.err)}); the other feeds were processed`) };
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

/** Anonymous JSON and RSS endpoints, and the app-only OAuth endpoint (oauth.reddit.com) used with vault credentials. */
export function redditUrls(w: Watcher): { json: string; rss: string; oauth: string } {
  const sub = w.target
    .trim()
    .replace(/^https?:\/\/(?:www\.|old\.)?reddit\.com/i, "")
    .replace(/^\/?r\//i, "")
    .replace(/\/.*$/, "");
  const q = w.query?.trim();
  const global = sub === "" || /^(search|all)$/i.test(sub);
  if (global && !q) throw new Error(`Reddit watcher ${w.id} needs a subreddit or a query`);
  const path = global ? "" : `/r/${encodeURIComponent(sub)}`;
  const build = (base: string, ext: string) =>
    q
      ? `${base}${path}/search${ext}?q=${encodeURIComponent(q)}&sort=new&limit=50${global ? "" : "&restrict_sr=1"}&raw_json=1`
      : `${base}${path}/new${ext}?limit=50&raw_json=1`;
  return { json: build("https://www.reddit.com", ".json"), rss: build("https://www.reddit.com", ".rss"), oauth: build("https://oauth.reddit.com", "") };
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

type RedditListing = { data?: { children?: { kind?: string; data?: RedditPost }[] } };

function redditListingEntries(listing: RedditListing): RawEntry[] {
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
  return entries;
}

/**
 * With Reddit app credentials in the vault: the OAuth API (Reddit blocks most anonymous requests). Without them, or
 * when OAuth fails: the anonymous JSON listing, then the RSS endpoint when Reddit answers 403/429.
 */
async function redditSource(w: Watcher, ctx: SourceContext): Promise<SourceResult> {
  const urls = redditUrls(w);
  const warnings: string[] = [];
  let token: string | undefined;
  try {
    token = await ctx.redditToken();
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    warnings.push(`Reddit sign-in with the stored app credentials failed (${errorText(err)}); used the public endpoints`);
  }
  if (token) {
    try {
      const listing = await ctx.http.getJson<RedditListing>(urls.oauth, { headers: { authorization: `Bearer ${token}` }, ...signalOpt(ctx) });
      return { entries: redditListingEntries(listing) };
    } catch (err) {
      if (ctx.signal?.aborted || !(err instanceof HttpError) || err.reason !== "status") throw err;
      warnings.push(`Reddit API answered ${err.status}; used the public endpoints`);
    }
  }
  const withWarnings = (r: SourceResult): SourceResult => (warnings.length ? { ...r, warnings } : r);
  try {
    return withWarnings({ entries: redditListingEntries(await ctx.http.getJson<RedditListing>(urls.json, signalOpt(ctx))) });
  } catch (err) {
    // Reddit often refuses anonymous JSON (403/429); the RSS endpoint usually still answers.
    if (!(err instanceof HttpError) || (err.status !== 403 && err.status !== 429 && err.reason !== "invalid-json")) throw err;
    const rss = await ctx.http.getText(urls.rss, { headers: { accept: "application/atom+xml, application/rss+xml, */*;q=0.5" }, ...signalOpt(ctx) });
    const feed = parseFeed(rss.text);
    return withWarnings({
      entries: feed.entries.map((e) => {
        const entry: RawEntry = { key: `reddit:${e.id}`, url: e.url, title: e.title, content: clip(e.text, MAX_CONTENT), sourceKind: "reddit" };
        if (e.publishedAt) entry.publishedAt = e.publishedAt;
        return entry;
      }),
    });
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

  if (isGithubTrending(w.target)) {
    const since = new Date(ctx.now().getTime() - TRENDING_DAYS * 86_400_000).toISOString().slice(0, 10);
    const query = `created:>=${since}${q ? ` ${q}` : ""}`;
    const res = await ctx.http.getJson<{ items?: GhRepo[] }>(`https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=stars&order=desc&per_page=30`, opts);
    return { entries: (res.items ?? []).map(repoEntry) };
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
  return { entries: (res.items ?? []).map(repoEntry) };
}

/** GitHub has no trending API: "trending" = repositories created in the last week, most stars first (optionally narrowed by the query, e.g. "language:typescript seo"). */
const TRENDING_DAYS = 7;
export const isGithubTrending = (target: string) => /^trending$/i.test(target.trim());

function repoEntry(r: GhRepo): RawEntry {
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

/** The compared text: the selected part of the page when the watcher has a selector (Watcher.query), else the main text. */
function watchedText(html: string, w: Watcher): { title: string; text: string } {
  const page = pageToText(html);
  const query = w.query?.trim();
  if (!query) return page;
  const parts = selectHtml(html, parseSelector(query));
  const text = htmlToText(parts.join("\n<p>"));
  if (!text) throw new Error(`Selector "${query}" matches nothing on ${w.target}; the page layout may have changed`);
  return { title: page.title, text };
}

async function webPageSource(w: Watcher, ctx: SourceContext): Promise<SourceResult> {
  const res = await ctx.http.getText(w.target, { headers: { accept: "text/html, */*;q=0.5" }, ...signalOpt(ctx) });
  const { title, text } = watchedText(res.text, w);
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
