import { decodeEntities, htmlToText, toIso } from "./text.ts";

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
  const src = xml.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, (_, body: string) => `\u0000${cdata.push(body) - 1}\u0000`);
  const restore = (s: string) => s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => cdata[Number(i)] ?? "");

  const isAtom = /<feed\b/i.test(src) && !/<rss\b/i.test(src);
  const blocks = isAtom ? elements(src, "entry") : elements(src, "item");
  const channel = isAtom ? src.replace(/<entry\b[\s\S]*?<\/entry>/gi, "") : src.replace(/<item\b[\s\S]*?<\/item>/gi, "");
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

function elements(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi");
  return [...xml.matchAll(re)].map((m) => m[0]);
}

function escapeTag(name: string): string {
  return name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Inner XML of the first <name> element (exact qualified name), or undefined. */
function inner(xml: string, name: string): string | undefined {
  const t = escapeTag(name);
  const m = new RegExp(`<${t}(?:\\s[^>]*)?(?:/>|>([\\s\\S]*?)</${t}>)`, "i").exec(xml);
  if (!m) return undefined;
  return m[1] ?? "";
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
  const links = [...block.matchAll(/<link\b[^>]*>/gi)].map((m) => m[0]);
  const alternate = links.find((l) => (attrOf(l, "rel") ?? "alternate") === "alternate") ?? links[0];
  return alternate ? (attrOf(alternate, "href") ?? "") : "";
}

function rdfAbout(block: string): string | undefined {
  const m = /^<item\b[^>]*>/i.exec(block);
  return m ? attrOf(m[0], "rdf:about") : undefined;
}
