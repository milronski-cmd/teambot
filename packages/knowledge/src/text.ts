import { createHash } from "node:crypto";

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  laquo: "«",
  raquo: "»",
  copy: "©",
  reg: "®",
  trade: "™",
  euro: "€",
  middot: "·",
  bull: "•",
};

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi, (m, body: string) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? Number.parseInt(body.slice(2), 16) : Number.parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return m;
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? m;
  });
}

const BLOCK_TAGS = "p|div|br|li|ul|ol|h[1-6]|tr|table|section|article|header|footer|blockquote|pre|hr|dd|dt|figcaption";
const HIDDEN_TAGS = ["script", "style", "noscript", "svg", "template", "iframe", "head", "nav", "form"];

/*
 * Security invariant: everything here runs on untrusted web content up to the fetch size cap, on the engine's only
 * thread. Every scan is linear: tag bodies use [^<>] so a "<" without ">" cannot make a match run to the end of the
 * input, and paired elements are cut with forward searches instead of lazy [\s\S]*? backtracking.
 */

/** Removes comments and the given elements in one pass; an element left open runs to the end, as in a browser. */
export function stripElements(html: string, tags: string[]): string {
  const open = new RegExp(`<!--|<(${tags.join("|")})\\b`, "gi");
  const parts: string[] = [];
  let at = 0;
  for (;;) {
    open.lastIndex = at;
    const m = open.exec(html);
    if (!m) break;
    parts.push(html.slice(at, m.index), " ");
    const from = m.index + m[0].length;
    let end = html.length;
    if (m[1] === undefined) {
      const close = html.indexOf("-->", from);
      if (close >= 0) end = close + 3;
    } else {
      const close = new RegExp(`</${m[1]}\\s*>`, "gi");
      close.lastIndex = from;
      const c = close.exec(html);
      if (c) end = c.index + c[0].length;
    }
    at = end;
  }
  parts.push(html.slice(at));
  return parts.join("");
}

/** Inner HTML of the first <tag …>…</tag>, or undefined. */
export function firstElement(html: string, tag: string): string | undefined {
  const open = new RegExp(`<${tag}\\b[^<>]*>`, "i").exec(html);
  if (!open) return undefined;
  const from = open.index + open[0].length;
  const close = new RegExp(`</${tag}\\s*>`, "gi");
  close.lastIndex = from;
  const c = close.exec(html);
  return c ? html.slice(from, c.index) : undefined;
}

/** HTML (or an HTML fragment) to readable plain text: one paragraph per line. */
export function htmlToText(html: string): string {
  let s = stripElements(html, HIDDEN_TAGS)
    .replace(new RegExp(`<\\/?(?:${BLOCK_TAGS})\\b[^<>]*>`, "gi"), "\n")
    .replace(/<[^<>]+>/g, " ");
  s = decodeEntities(s);
  return s
    .split("\n")
    .map((line) => line.replace(/[ \t\f\v ]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

/** The readable part of a full HTML page: <main>/<article> when present, otherwise <body>. */
export function pageToText(html: string): { title: string; text: string } {
  const title = htmlToText(firstElement(html, "title") ?? "").replace(/\n/g, " ");
  const main = firstElement(html, "main") ?? firstElement(html, "article");
  const body = main ?? firstElement(html, "body") ?? html;
  const withoutChrome = main ? body : stripElements(body, ["header", "footer", "aside"]);
  return { title, text: htmlToText(withoutChrome) };
}

/** Markdown-ish text (GitHub bodies) to plain text: drops link targets, emphasis and code fences. */
export function markdownToText(md: string): string {
  const withoutFences = md
    .split("```")
    .map((part, i, all) => (i % 2 === 1 && i < all.length - 1 ? " " : part))
    .join(" ");
  return withoutFences
    .replace(/!\[[^\][]*\]\([^()]*\)/g, " ")
    .replace(/\[([^\][]*)\]\([^()]*\)/g, "$1")
    .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, "$1")
    .replace(/[*_`>#]+/g, " ")
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

export function clip(s: string, max: number): string {
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

export function normalizeForHash(s: string): string {
  return s.toLowerCase().replace(/\s+/g, " ").trim();
}

export function sha256(s: string): string {
  return createHash("sha256").update(s).digest("hex");
}

export function contentHash(title: string, content: string): string {
  return sha256(`${normalizeForHash(title)}\n${normalizeForHash(content)}`);
}

/** Lowercased host without "www."; empty string for invalid URLs. */
export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** Two sources are independent when they live on different sites. old.reddit.com and reddit.com are the same site. */
export function siteOf(url: string): string {
  const host = hostOf(url);
  const parts = host.split(".");
  if (parts.length <= 2) return host;
  const secondLevel = parts[parts.length - 2] ?? "";
  const keep = ["co", "com", "org", "net", "gov", "ac", "edu"].includes(secondLevel) ? 3 : 2;
  return parts.slice(-keep).join(".");
}

const TRACKING_PARAMS = /^(utm_[a-z]+|fbclid|gclid|mc_cid|mc_eid|ref|ref_src)$/i;

/** URL key for duplicate detection: no fragment, no tracking params, no trailing slash, lowercased host. */
export function urlKey(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    for (const k of [...u.searchParams.keys()]) if (TRACKING_PARAMS.test(k)) u.searchParams.delete(k);
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    const s = u.toString();
    return s.endsWith("/") ? s.slice(0, -1) : s;
  } catch {
    return url.trim();
  }
}

export function toIso(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const d = typeof value === "number" ? new Date(value < 1e12 ? value * 1000 : value) : new Date(String(value));
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function tokens(s: string): string[] {
  return normalizeForHash(s)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 2);
}

export function jaccard(a: string, b: string): number {
  const A = new Set(tokens(a));
  const B = new Set(tokens(b));
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}
