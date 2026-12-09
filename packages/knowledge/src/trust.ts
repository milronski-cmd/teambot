import type { KnowledgeItem, Trust } from "@teambot/contracts";
import { hostOf, siteOf } from "./text.ts";

/**
 * Trust rules (enforced here, not in a prompt):
 *  - Starting level: the watcher's own `trust` when the person set one; otherwise by source: Google Search Central,
 *    a project's own releases and configured official hosts are "official"; Reddit, Hacker News, GitHub, forums and
 *    YouTube are "community"; anything else is "unverified". The starting level is kept as `sourceTrust`.
 *  - Community knowledge is never filtered or scored down for being community: in search it weighs the same as official.
 *  - Trust rises: one independent confirmation (another site) lifts "unverified" to "community"; a confirmation by an
 *    official source lifts to "official"; a confirmation by our own results lifts to "own-result".
 *  - Trust falls: an independent source that contradicts an item and is at least as trusted as the item's current
 *    level lowers it one level (never below "unverified"). Weaker sources are recorded as disputes only. Our own
 *    results are never lowered by outside sources.
 *  - Search weight: confirmations add up to +0.2, disputes take off up to -0.3.
 */
export const TRUST_RANK: Record<Trust, number> = { unverified: 0, community: 1, official: 2, "own-result": 3 };

const COMMUNITY_KINDS = new Set<KnowledgeItem["sourceKind"]>(["reddit", "hackernews", "github", "forum", "youtube"]);
const LOWER: Record<Trust, Trust> = { "own-result": "own-result", official: "community", community: "unverified", unverified: "unverified" };

export function initialTrust(sourceKind: KnowledgeItem["sourceKind"], url: string, officialHosts: string[], hint?: Trust, watcherTrust?: Trust): Trust {
  if (watcherTrust) return watcherTrust;
  if (hint) return hint;
  if (sourceKind === "google-updates") return "official";
  const host = hostOf(url);
  if (host && officialHosts.some((h) => host === h.toLowerCase() || host.endsWith(`.${h.toLowerCase()}`))) return "official";
  if (COMMUNITY_KINDS.has(sourceKind)) return "community";
  return "unverified";
}

export function maxTrust(a: Trust, b: Trust): Trust {
  return TRUST_RANK[a] >= TRUST_RANK[b] ? a : b;
}

/** Same site (or already confirmed by that site) does not count as an independent confirmation. */
export function isIndependent(item: KnowledgeItem, url: string): boolean {
  const site = siteOf(url);
  if (!site || site === siteOf(item.url)) return false;
  return !item.confirmations.some((c) => siteOf(c.url) === site);
}

/** Adds a confirmation and raises trust. Returns undefined when the confirmation is not independent. */
export function applyConfirmation(item: KnowledgeItem, source: { url: string; trust: Trust; at: string }): KnowledgeItem | undefined {
  if (source.trust !== "own-result" && !isIndependent(item, source.url)) return undefined;
  if (item.confirmations.some((c) => c.url === source.url)) return undefined;
  let trust = item.trust;
  if (source.trust === "own-result") trust = maxTrust(trust, "own-result");
  else if (source.trust === "official") trust = maxTrust(trust, "official");
  else trust = maxTrust(trust, "community");
  return { ...item, trust, confirmations: [...item.confirmations, { url: source.url, at: source.at }] };
}

/**
 * Trust after an independent contradiction. Returns the lowered item, or undefined when trust stays (weaker source,
 * same site, or an own result).
 */
export function applyContradiction(item: KnowledgeItem, source: { url: string; trust: Trust }): KnowledgeItem | undefined {
  const site = siteOf(source.url);
  if (!site || site === siteOf(item.url) || item.trust === "own-result") return undefined;
  if (TRUST_RANK[source.trust] < TRUST_RANK[item.trust]) return undefined;
  const lowered = LOWER[item.trust];
  return lowered === item.trust ? undefined : { ...item, trust: lowered };
}

/**
 * The trust a stored item lends when it confirms or contradicts another item: what its own source is worth
 * (`sourceTrust`), not the level confirmations raised it to. Otherwise trust would spread from item to item (a Reddit
 * post confirmed by Google would make every later similar post "official"), and only our own measured results may give
 * "own-result". Items stored before sourceTrust existed fall back to the starting rule for their source.
 */
export function sourceTrust(item: KnowledgeItem, officialHosts: string[]): Trust {
  const own = item.sourceTrust ?? (item.confirmations.length === 0 ? item.trust : initialTrust(item.sourceKind, item.url, officialHosts));
  return own === "own-result" ? "official" : own;
}

/** Search weight. Community equals official; confirmations add up to +0.2, disputes take off up to -0.3. */
export function trustWeight(item: KnowledgeItem, disputes = 0): number {
  const base: Record<Trust, number> = { "own-result": 1.2, official: 1, community: 1, unverified: 0.85 };
  return base[item.trust] + Math.min(0.2, 0.05 * item.confirmations.length) - Math.min(0.3, 0.1 * disputes);
}
