import { createHash } from "node:crypto";

/** Rough token estimate (chars / 4); good enough for budgeting prompt context. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 4);

const QUOTES = /[‘’‚‛`´]/g;
const DQUOTES = /[“”„‟]/g;
const DASHES = /[‐-―−]/g;

/** Lowercased, diacritics stripped, typography folded, whitespace collapsed. */
export function normalizeText(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(QUOTES, "'")
    .replace(DQUOTES, '"')
    .replace(DASHES, "-")
    .replace(/\s+/g, " ")
    .trim();
}

export const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");

export const contentHash = (s: string): string => sha256(normalizeText(s));

export function words(s: string): string[] {
  return normalizeText(s).match(/[\p{L}\p{N}]+/gu) ?? [];
}

const STOPWORDS = new Set(
  (
    "a an the and or but of to in on at for from by with about as is are was were be been being it its this that these those " +
    "what which who whom how when where why do does did i you he she we they me us him her them my your our their mine " +
    "can could will would should shall may might must has have had not no yes so if then than there here just also very " +
    "de het een en of maar van te in op aan voor uit met over als is zijn was waren ben bent wordt worden werd " +
    "wat welke wie hoe wanneer waar waarom doe doet deed ik jij je u hij zij ze wij we mij me hem haar ons hun mijn jouw " +
    "uw onze kan kun kunnen zal zou zullen moet moeten heeft hebben had niet geen ja nee dus dan er die dat deze dit om " +
    "tot naar ook nog al wel toch eens bij " +
    "know tell please weet weten vertel zeg graag alsjeblieft"
  ).split(" "),
);

/** Content words (stopwords removed, length >= 2), unique, in order of appearance. */
export function keywords(s: string): string[] {
  const out: string[] = [];
  for (const w of words(s)) {
    if (w.length < 2 || STOPWORDS.has(w) || out.includes(w)) continue;
    out.push(w);
  }
  return out;
}

export function jaccard(a: string[], b: string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  const sa = new Set(a);
  const sb = new Set(b);
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  return inter / (sa.size + sb.size - inter);
}

/**
 * Keyword overlap across word forms ("bedrag" ~ "bedragen", "verzint" ~ "verzinnen"): the share of the smaller set's
 * keywords that the other set has. Finds paraphrases jaccard misses; only good enough to ask the model about them.
 */
export function stemOverlap(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0;
  const [small, large] = a.length <= b.length ? [a, b] : [b, a];
  const stem = (w: string) => (w.length > 6 ? w.slice(0, 6) : w);
  const same = (x: string, y: string) => x === y || (Math.min(x.length, y.length) >= 5 && stem(x) === stem(y));
  let hit = 0;
  for (const w of small) if (large.some((v) => same(w, v))) hit++;
  return hit / small.length;
}

/** Share of query keywords found in the text (prefix match, so "warmtepomp" covers "warmtepompen"). */
export function termCoverage(queryTerms: string[], text: string): number {
  if (queryTerms.length === 0) return 0;
  const ws = words(text);
  let hit = 0;
  for (const t of queryTerms) if (ws.some((w) => w.startsWith(t) || (w.length >= 4 && t.startsWith(w)))) hit++;
  return hit / queryTerms.length;
}

/** FTS5 term built from an alphanumeric keyword (prefix match from 3 chars), so user text never injects FTS syntax. */
export const ftsTerm = (t: string): string => (t.length >= 3 ? `"${t}"*` : `"${t}"`);

export function ftsQuery(text: string): string | undefined {
  const terms = keywords(text).slice(0, 24);
  if (terms.length === 0) return undefined;
  return terms.map(ftsTerm).join(" OR ");
}

/** Share of the query's IDF weight whose terms occur in the text (same prefix rule as ftsTerm). */
export function weightedCoverage(terms: { term: string; idf: number }[], text: string): number {
  const total = terms.reduce((s, t) => s + t.idf, 0);
  if (total <= 0) return 0;
  const ws = words(text);
  let hit = 0;
  for (const t of terms) if (ws.some((w) => (t.term.length >= 3 ? w.startsWith(t.term) : w === t.term))) hit += t.idf;
  return hit / total;
}

/** Id-safe form of a name in any script ("Zonnig BV" -> "zonnig-bv", "Москва" -> "москва"). */
export function slug(s: string): string {
  const out = [...normalizeText(s).replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "")].slice(0, 60).join("").replace(/-+$/, "");
  return out || `h${sha256(s).slice(0, 12)}`;
}

/** JSON with sorted keys, for state comparison. */
export function canonical(v: unknown): string {
  return JSON.stringify(v, (_k, val: unknown) => {
    if (val && typeof val === "object" && !Array.isArray(val)) {
      const o = val as Record<string, unknown>;
      return Object.fromEntries(Object.keys(o).sort().map((k) => [k, o[k]]));
    }
    return val;
  });
}

/** The numbers in a text; two near-identical texts with different numbers are an update, not a duplicate. */
export const numberSignature = (text: string): string => [...new Set(text.match(/\d+(?:[.,]\d+)*/g) ?? [])].sort().join("|");
