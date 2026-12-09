import type { BrowserContext } from "playwright-core";
import type { Login } from "@teambot/contracts";
import { cookieDomainMatches, hostMatches, originMatches, siteUrl } from "../util/sites.ts";

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix seconds; -1 for a session cookie. */
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite: "Strict" | "Lax" | "None";
}

export interface StorageState {
  cookies: StoredCookie[];
  origins: { origin: string; localStorage: { name: string; value: string }[] }[];
}

/** Vault secret layout for a browser-session login. The secret never leaves this package. */
export interface SessionSecret {
  storageState: string;
  savedAt: string;
  userAgent: string;
  source: string;
}

export function parseSessionSecret(secret: Record<string, string> | undefined): StorageState | undefined {
  const raw = secret?.["storageState"];
  if (!raw) return undefined;
  try {
    const s = JSON.parse(raw) as Partial<StorageState>;
    return { cookies: Array.isArray(s.cookies) ? s.cookies : [], origins: Array.isArray(s.origins) ? s.origins : [] };
  } catch {
    return undefined;
  }
}

/** Only the part of a captured state that belongs to the login's sites. */
export function filterState(state: StorageState, sites: string[]): StorageState {
  return {
    cookies: state.cookies.filter((c) => cookieDomainMatches(c.domain, sites)),
    origins: state.origins.filter((o) => originMatches(o.origin, sites) && o.localStorage.length > 0),
  };
}

export type SessionVerdict = "ok" | "expired" | "needs-login";

/**
 * Static session check (no network): no cookies for the login's sites means never logged in;
 * only expired persistent cookies left means the session ran out.
 */
export function staticVerdict(state: StorageState | undefined, sites: string[], nowSec: number): SessionVerdict {
  if (!state) return "needs-login";
  const relevant = filterState(state, sites).cookies;
  if (relevant.length === 0) return "needs-login";
  const alive = relevant.filter((c) => c.expires === -1 || c.expires <= 0 || c.expires > nowSec);
  return alive.length > 0 ? "ok" : "expired";
}

/** Latest expiry among the login's persistent cookies (session cookies count as "now"). */
export function latestExpiry(state: StorageState, sites: string[], nowSec: number): number {
  let max = 0;
  for (const c of filterState(state, sites).cookies) max = Math.max(max, c.expires > 0 ? c.expires : nowSec);
  return max;
}

/**
 * Where a live session check looks and what proves "still logged in": the login's checkUrl when it is an http(s)
 * page of one of its sites (else its first site), and its loggedInSelector when set. Undefined without sites.
 */
export function liveCheckTarget(login: Pick<Login, "sites" | "checkUrl" | "loggedInSelector">): { url: string; selector?: string } | undefined {
  const first = login.sites[0];
  if (!first) return undefined;
  let url = siteUrl(first);
  if (login.checkUrl) {
    try {
      const u = new URL(login.checkUrl);
      if ((u.protocol === "https:" || u.protocol === "http:") && login.sites.some((s) => hostMatches(u.hostname, s))) url = u.href;
    } catch {}
  }
  const selector = login.loggedInSelector?.trim();
  return selector ? { url, selector } : { url };
}

/** The person configured a reliable check (a selector only present when logged in). */
export const hasExplicitCheck = (login: Pick<Login, "loggedInSelector">): boolean => Boolean(login.loggedInSelector?.trim());

const LOGIN_PATH = /(^|[/._-])(log-?in|sign-?in|signin|auth|sso|session\/new|account\/login|wp-login\.php)([/._?-]|$)/i;

/** Heuristic for "this page is a login wall": a login-like path, or a visible password field. */
export function looksLikeLoginWall(url: string, hasPasswordField: boolean): boolean {
  if (hasPasswordField) return true;
  try {
    const u = new URL(url);
    return LOGIN_PATH.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * Puts a stored session into a running browser without touching other sites: cookies are added,
 * localStorage is written per origin on a page whose requests are answered locally (no network).
 */
export async function injectState(context: BrowserContext, state: StorageState): Promise<void> {
  if (state.cookies.length > 0) await context.addCookies(state.cookies);
  if (state.origins.length === 0) return;
  const page = await context.newPage();
  try {
    await page.route("**/*", (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<html></html>" }));
    for (const o of state.origins) {
      await page.goto(o.origin, { waitUntil: "domcontentloaded" });
      await page.evaluate((items) => {
        for (const { name, value } of items) localStorage.setItem(name, value);
      }, o.localStorage);
    }
  } finally {
    await page.close().catch(() => {});
  }
}

/** Removes a login's cookies from a browser (login no longer permitted, or held by another agent). */
export async function clearSiteCookies(context: BrowserContext, sites: string[]): Promise<number> {
  if (sites.length === 0) return 0;
  const cookies = await context.cookies();
  const domains = [...new Set(cookies.filter((c) => cookieDomainMatches(c.domain, sites)).map((c) => c.domain))];
  for (const domain of domains) await context.clearCookies({ domain });
  return domains.length;
}

export async function captureState(context: BrowserContext): Promise<StorageState> {
  const s = await context.storageState();
  return {
    cookies: s.cookies.map((c) => ({ name: c.name, value: c.value, domain: c.domain, path: c.path, expires: c.expires, httpOnly: c.httpOnly, secure: c.secure, sameSite: c.sameSite })),
    origins: s.origins.map((o) => ({ origin: o.origin, localStorage: o.localStorage.map((i) => ({ name: i.name, value: i.value })) })),
  };
}

/** Same cookies (name/domain/path/value) for the login's sites? */
export function sameSession(a: StorageState, b: StorageState, sites: string[]): boolean {
  const key = (s: StorageState) => filterState(s, sites).cookies.map((c) => `${c.domain}|${c.path}|${c.name}=${c.value}`).sort().join("\n");
  return key(a) === key(b);
}
