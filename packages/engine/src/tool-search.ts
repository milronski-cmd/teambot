/*
 * Ported from Hermes Agent tools/tool_search_catalog.py (MIT License,
 * Copyright (c) 2025 Nous Research). BM25 over name + source + description + parameter names,
 * with the rarest-token admission gate and the term-coverage floor. The Snowball stemmer is
 * replaced by a small suffix stripper for English and Dutch; the budgeted listing is simplified.
 */
import type { ToolDescriptor } from "@teambot/contracts";

export interface CatalogEntry {
  id: string;
  description: string;
  descriptor: ToolDescriptor;
  tokens: string[];
}

interface CorpusStats {
  docLengths: number[];
  avgDl: number;
  docFreq: Map<string, number>;
  nDocs: number;
}

const TOKEN_RE = /[\p{L}\p{N}]+/gu;
const MIN_QUERY_TERM_COVERAGE = 0.5;
const MIN_ANSWERABLE_TERMS_FOR_COVERAGE = 4;
export function stem(token: string): string {
  if (token.length <= 4) return token;
  let t = token;
  if (t.endsWith("ies") && t.length > 5) t = `${t.slice(0, -3)}y`;
  else if (t.endsWith("ing") && t.length >= 6) t = t.slice(0, -3);
  else if (t.endsWith("ed") && t.length >= 5) t = t.slice(0, -2);
  else if (/(s|x|z|ch|sh)es$/.test(t)) t = t.slice(0, -2);
  else if (t.endsWith("s") && !t.endsWith("ss")) t = t.slice(0, -1);
  if (t.length > 4 && t.endsWith("e")) t = t.slice(0, -1);
  return t;
}

export function tokenize(text: string): string[] {
  if (!text) return [];
  const spaced = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return (spaced.match(TOKEN_RE) ?? []).map((t) => stem(t.toLowerCase()));
}

function searchText(d: ToolDescriptor): string {
  const id = d.id.replace(/^mcp:/, "");
  const nameWords = `${id} ${d.name}`.replace(/[_.:\-/]/g, " ");
  const props = d.inputSchema["properties"];
  const params = props && typeof props === "object" ? Object.keys(props).join(" ") : "";
  const source = d.source.startsWith("mcp:") ? d.source.slice(4).replace(/[_.:\-/]/g, " ") : "";
  return `${nameWords} ${source} ${d.description} ${params}`;
}

export function buildCatalog(tools: ToolDescriptor[]): CatalogEntry[] {
  return tools.map((d) => ({ id: d.id, description: d.description, descriptor: d, tokens: tokenize(searchText(d)) }));
}

function corpusStats(catalog: CatalogEntry[]): CorpusStats {
  const docLengths = catalog.map((e) => e.tokens.length);
  const avgDl = docLengths.reduce((a, b) => a + b, 0) / Math.max(docLengths.length, 1);
  const docFreq = new Map<string, number>();
  for (const e of catalog) for (const t of new Set(e.tokens)) docFreq.set(t, (docFreq.get(t) ?? 0) + 1);
  return { docLengths, avgDl, docFreq, nDocs: catalog.length };
}

function idf(token: string, s: CorpusStats): number {
  const df = s.docFreq.get(token) ?? 0;
  return Math.log(1 + (s.nDocs - df + 0.5) / (df + 0.5));
}

function bm25(queryTokens: string[], docTokens: string[], s: CorpusStats, k1 = 1.5, b = 0.75): number {
  const tf = new Map<string, number>();
  for (const t of docTokens) tf.set(t, (tf.get(t) ?? 0) + 1);
  const dl = docTokens.length;
  let score = 0;
  for (const q of queryTokens) {
    const df = s.docFreq.get(q) ?? 0;
    const f = tf.get(q) ?? 0;
    if (df && f) score += (idf(q, s) * f * (k1 + 1)) / (f + k1 * (1 - b + (b * dl) / Math.max(s.avgDl, 1)));
  }
  return score;
}

function requiredCoverage(answerable: number): number {
  return answerable < MIN_ANSWERABLE_TERMS_FOR_COVERAGE ? 1 : Math.ceil(answerable * MIN_QUERY_TERM_COVERAGE);
}

/**
 * Top `limit` entries by BM25; an exact id/name match ranks first. A document is admitted only when it
 * carries the query's rarest token (the word naming the intent) and, for long queries, at least half
 * of the query terms that exist in the catalog: one-token matches on common words do not fill the slots.
 */
export function searchCatalog(catalog: CatalogEntry[], query: string, limit = 5): CatalogEntry[] {
  const queryTokens = catalog.length && limit > 0 ? tokenize(query) : [];
  if (!queryTokens.length) return [];
  const s = corpusStats(catalog);
  const gate = queryTokens.reduce((best, t) => (idf(t, s) > idf(best, s) ? t : best));
  const answerable = new Set(queryTokens.filter((t) => (s.docFreq.get(t) ?? 0) > 0));
  const required = requiredCoverage(answerable.size);
  const exact = query.trim().toLowerCase();
  const isExact = (e: CatalogEntry) => e.id.toLowerCase() === exact || e.descriptor.name.toLowerCase() === exact;
  const scored: { score: number; entry: CatalogEntry }[] = [];
  for (const entry of catalog) {
    if (!isExact(entry)) {
      const tokens = new Set(entry.tokens);
      if (!tokens.has(gate)) continue;
      let covered = 0;
      for (const t of answerable) if (tokens.has(t)) covered++;
      if (covered < required) continue;
    }
    scored.push({ score: isExact(entry) ? Number.POSITIVE_INFINITY : bm25(queryTokens, entry.tokens, s), entry });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((x) => x.entry);
}

function firstSentence(text: string, maxChars = 80): string {
  const line = text.split("\n")[0]?.trim() ?? "";
  const m = /^(.*?[.!?])(\s|$)/.exec(line);
  const s = m?.[1] ?? line;
  return s.length > maxChars ? `${s.slice(0, maxChars - 1)}…` : s;
}

/** Listing for the tool_search description: "- id: first sentence", falling back to ids only, within maxChars. */
export function catalogListing(catalog: CatalogEntry[], maxChars: number): string {
  const full = catalog.map((e) => `- ${e.id}: ${firstSentence(e.description)}`).join("\n");
  if (full.length <= maxChars) return full;
  const ids = catalog.map((e) => e.id).join(", ");
  if (ids.length <= maxChars) return ids;
  const sources = new Map<string, number>();
  for (const e of catalog) sources.set(e.descriptor.source, (sources.get(e.descriptor.source) ?? 0) + 1);
  return [...sources].map(([src, n]) => `- ${src}: ${n} tools`).join("\n");
}
