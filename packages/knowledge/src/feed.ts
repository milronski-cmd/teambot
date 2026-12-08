import { decodeEntities, htmlToText, stripElements, toIso } from "./text.ts";

export interface FeedEntry {
  id: string;
  title: string;
  url: string;
  /** Plain text of the entry content/summary. */
  text: string;
  author?: string;
  publishedAt?: string;
}

export interface Feed {
  title: string;
  entries: FeedEntry[];
}

/**
 * Tolerant RSS 2.0 / RSS 1.0 (RDF) / Atom parser. Feeds are regular enough that a tag scanner works,
 * and it avoids a full XML dependency. CDATA sections are protected before scanning.
 */
export function parseFeed(xml: string): Feed {
  const cdata: string[] = [];
  const src = protectCdata(xml, cdata);
  const restore = (s: string) => s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => cdata[Number(i)] ?? "");

  const isAtom = /<feed\b/i.test(src) && !/<rss\b/i.test(src);
  const blocks = isAtom ? elements(src, "entry") : elements(src, "item");
  const channel = stripElements(src, [isAtom ? "entry" : "item"]);
  const title = textOf(restore(inner(channel, "title") ?? ""));

  const entries: FeedEntry[] = [];
  for (const block of blocks) {
    const get = (...names: string[]) => {
      for (const n of names) {
        const v = inner(block, n);
        if (v !== undefined) return restore(v);
      }
      return undefined;
    };
    const entryTitle = textOf(get("title") ?? "");
    const url = isAtom ? atomLink(block) : (textOf(get("link") ?? "") || rdfAbout(block) || "");
    const guid = textOf(get("guid", "id") ?? "");
    const body = get("content:encoded", "content", "media:description", "description", "summary") ?? "";
    const authorXml = get("author", "dc:creator") ?? "";
    const author = textOf(inner(authorXml, "name") ?? authorXml).split("\n")[0] || undefined;
    const published = toIso(textOf(get("pubDate", "published", "dc:date", "updated") ?? ""));
    const resolvedUrl = url || (/^https?:\/\//.test(guid) ? guid : "");
    if (!entryTitle && !resolvedUrl) continue;
    const entry: FeedEntry = { id: guid || resolvedUrl || entryTitle, title: entryTitle, url: resolvedUrl, text: textOf(body) };
    if (author) entry.author = author;
    if (published) entry.publishedAt = published;
    entries.push(entry);
  }
  return { title, entries };
}

export function looksLikeFeed(text: string): boolean {
  return /<(rss|feed|rdf:RDF)\b/i.test(text.slice(0, 2000));
}

/*
 * Security invariant: feeds are untrusted and can be megabytes. Every scan here is linear (forward searches, tag
 * bodies limited by [^<>]); lazy [\s\S]*? patterns go quadratic on unclosed tags and would block the engine.
 */

function protectCdata(xml: string, store: string[]): string {
  const parts: string[] = [];
  let at = 0;
  for (;;) {
    const open = xml.indexOf("<![CDATA[", at);
    if (open < 0) break;
    const close = xml.indexOf("]]>", open + 9);
    if (close < 0) break;
    parts.push(xml.slice(at, open), `\u0000${store.push(xml.slice(open + 9, close)) - 1}\u0000`);
    at = close + 3;
  }
  parts.push(xml.slice(at));
  return parts.join("");
}

/** Position of the first </name> at or after `from` (case-insensitive), or undefined. */
function closeAt(xml: string, name: string, from: number): { index: number; end: number } | undefined {
  const re = new RegExp(`</${escapeTag(name)}\\s*>`, "gi");
  re.lastIndex = from;
  const m = re.exec(xml);
  return m ? { index: m.index, end: m.index + m[0].length } : undefined;
}

function elements(xml: string, tag: string): string[] {
  const open = new RegExp(`<${tag}\\b[^<>]*>`, "gi");
  const out: string[] = [];
  for (;;) {
    const m = open.exec(xml);
    if (!m) break;
    const close = closeAt(xml, tag, m.index + m[0].length);
    if (!close) break;
    out.push(xml.slice(m.index, close.end));
    open.lastIndex = close.end;
  }
  return out;
}

function escapeTag(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Inner XML of the first <name> element (exact qualified name), or undefined. */
function inner(xml: string, name: string): string | undefined {
  const open = new RegExp(`<${escapeTag(name)}(?:\\s[^<>]*)?\\/?>`, "i").exec(xml);
  if (!open) return undefined;
  if (open[0].endsWith("/>")) return "";
  const from = open.index + open[0].length;
  const close = closeAt(xml, name, from);
  return close ? xml.slice(from, close.index) : undefined;
}

/** Entry text: decode escaped HTML, strip tags, decode again. */
function textOf(s: string): string {
  const decoded = /<[a-z!/]/i.test(s) ? s : decodeEntities(s);
  return htmlToText(decoded);
}

function attrOf(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(tag);
  if (!m) return undefined;
  return decodeEntities(m[2] ?? m[3] ?? "");
}

function atomLink(block: string): string {
  const links = [...block.matchAll(/<link\b[^<>]*>/gi)].map((m) => m[0]);
  const alternate = links.find((l) => (attrOf(l, "rel") ?? "alternate") === "alternate") ?? links[0];
  return alternate ? (attrOf(alternate, "href") ?? "") : "";
}

function rdfAbout(block: string): string | undefined {
  const m = /^<item\b[^<>]*>/i.exec(block);
  return m ? attrOf(m[0], "rdf:about") : undefined;
}
