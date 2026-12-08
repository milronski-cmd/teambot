import type { AgentAccess } from "@teambot/contracts";

/** "https://app.example.com/x" -> "app.example.com"; "*.example.com" / ".example.com" -> "example.com". */
export function siteHost(site: string): string {
  const s = site.trim().toLowerCase();
  if (!s) return "";
  let host = s;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(s)) {
    try {
      host = new URL(s).hostname;
    } catch {
      return "";
    }
  } else {
    host = s.split("/")[0] ?? "";
    host = host.split(":")[0] ?? "";
  }
  return host.replace(/^\*\./, "").replace(/^\./, "");
}

/** True when `host` is `site` or one of its subdomains. */
export function hostMatches(host: string, site: string): boolean {
  const h = host.toLowerCase().replace(/^\./, "");
  const s = siteHost(site);
  return s !== "" && (h === s || h.endsWith(`.${s}`));
}

/**
 * A cookie for `.example.com` belongs to site `app.example.com` and the other way round.
 * Security invariant: a login without sites owns no cookies, so it can never carry another login's session.
 */
export function cookieDomainMatches(cookieDomain: string, sites: string[]): boolean {
  const d = cookieDomain.toLowerCase().replace(/^\./, "");
  return sites.some((site) => {
    const s = siteHost(site);
    return s !== "" && (d === s || d.endsWith(`.${s}`) || s.endsWith(`.${d}`));
  });
}

export function originMatches(origin: string, sites: string[]): boolean {
  try {
    const host = new URL(origin).hostname;
    return sites.some((s) => hostMatches(host, s));
  } catch {
    return false;
  }
}

/** URL to open for a login: its first site, https when no scheme is given. */
export function siteUrl(site: string): string {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(site) ? site : `https://${site.replace(/^\*\./, "")}`;
}

export type SiteVerdict = { ok: true } | { ok: false; reason: string };

/** Agent site policy, enforced in code: blocked wins, a non-empty allow list is exhaustive, only http(s). */
export function checkSite(url: string, access: Pick<AgentAccess, "sitesAllowed" | "sitesBlocked"> | undefined): SiteVerdict {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reason: `invalid URL: ${url}` };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    if (parsed.href === "about:blank") return { ok: true };
    return { ok: false, reason: `only http(s) pages may be opened, not ${parsed.protocol}` };
  }
  const host = parsed.hostname;
  if (access?.sitesBlocked.some((s) => hostMatches(host, s))) return { ok: false, reason: `${host} is blocked for this agent` };
  if (access && access.sitesAllowed.length > 0 && !access.sitesAllowed.some((s) => hostMatches(host, s))) {
    return { ok: false, reason: `${host} is not in this agent's allowed sites` };
  }
  return { ok: true };
}
