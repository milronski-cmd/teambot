/*
 * Ported from Hermes Agent tools/memory_tool_store.py (MIT License, Copyright (c) 2025 Nous Research):
 * tolerant old_text matching for bounded-memory edits (whole-entry exact match first, then substring,
 * then typography-folded substring), ambiguity detection, closest-entry hints and the span counter
 * used by "patch".
 */

const FOLD_QUOTES = /["`‘’‚‛“”„‟]/g;
const FOLD_DASHES = /[‐-―−]/g;

export function normalizeForMatch(text: string): string {
  return text.replace(/\\n/g, " ").replace(FOLD_QUOTES, "'").replace(FOLD_DASHES, "-").split(/\s+/).filter(Boolean).join(" ");
}

export function substringMatches(entries: string[], oldText: string): number[] {
  const exact = entries.flatMap((e, i) => (e.includes(oldText) ? [i] : []));
  if (exact.length > 0) return exact;
  const needle = normalizeForMatch(oldText);
  if (!/[\p{L}\p{N}]/u.test(needle)) return [];
  return entries.flatMap((e, i) => (normalizeForMatch(e).includes(needle) ? [i] : []));
}

/** Index of the entry oldText selects; distinct multiple matches are ambiguous, exact duplicates are not. */
export function findUniqueMatch(entries: string[], oldText: string): { index?: number; ambiguous: boolean } {
  const exact = entries.flatMap((e, i) => (e === oldText ? [i] : []));
  const matches = exact.length > 0 ? exact : substringMatches(entries, oldText);
  if (new Set(matches.map((i) => entries[i])).size > 1) return { ambiguous: true };
  return matches[0] === undefined ? { ambiguous: false } : { index: matches[0], ambiguous: false };
}

export function closestEntries(entries: string[], oldText: string): string[] {
  const words = (t: string) => new Set(t.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []);
  const w = words(oldText);
  if (w.size === 0) return [];
  return entries
    .map((e, i) => {
      const ew = words(e);
      let n = 0;
      for (const x of w) if (ew.has(x)) n++;
      return { score: n / w.size, i };
    })
    .filter((s) => s.score >= 0.3)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, 3)
    .map((s) => entries[s.i]!);
}

/** Occurrences of span in text, overlapping ones included. */
export function spanOccurrences(text: string, span: string): number {
  if (!span) return 0;
  let n = 0;
  for (let i = 0; i + span.length <= text.length; i++) if (text.startsWith(span, i)) n++;
  return n;
}
