import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { DEVICE_COOKIE, SESSION_COOKIE, SESSION_TOKEN_FILE, type Device } from "@teambot/contracts";
import type { Principal } from "./http.ts";

export { DEVICE_COOKIE, SESSION_COOKIE };

/** A fresh local session token per engine start, readable by the user's own processes (desktop shell, CLI). */
export function createSessionToken(deps: { home: string; fileName?: string }): { token: string; path: string } {
  const token = randomBytes(32).toString("base64url");
  const path = join(deps.home, deps.fileName ?? SESSION_TOKEN_FILE);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, token, { encoding: "utf8", mode: 0o600 });
  return { token, path };
}

export function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  const a = addr.startsWith("::ffff:") ? addr.slice(7) : addr;
  return a === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "[::1]" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/**
 * Host header check against DNS rebinding: a page on attacker.example that resolves to 127.0.0.1 is
 * same-origin for the browser, so only the Host header gives it away.
 */
export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  try {
    return isLoopbackHostname(new URL(`http://${host}`).hostname);
  } catch {
    return false;
  }
}

export function allLoopback(hosts: string[]): boolean {
  return hosts.length > 0 && hosts.every(isLoopbackHost);
}

/**
 * From this PC itself: a loopback connection under a loopback host name. Anything else is another host, also a
 * loopback connection with a foreign Host (DNS rebinding, or a proxy such as Tailscale Serve forwarding a phone).
 */
export function isLocalRequest(remoteAddress: string | undefined, hosts: string[]): boolean {
  return isLoopbackAddress(remoteAddress) && allLoopback(hosts);
}

/** Host header (if any) plus the URL host, which node-server takes from an absolute request target. */
export function requestHosts(c: Context): string[] {
  const out: string[] = [];
  const h = c.req.header("host");
  if (h) out.push(h);
  try {
    out.push(new URL(c.req.url).host);
  } catch {
    out.push("");
  }
  return out;
}

/**
 * Browsers treat every localhost port as the same site, so SameSite cookies do not keep another local app out.
 * Allowed: the engine's own origin (the Origin's host is the loopback Host this request was sent to) and the
 * configured extra origins (the Vite dev server).
 */
export function isAllowedOrigin(origin: string | undefined, host: string | undefined, extra: readonly string[] = []): boolean {
  if (!origin) return false;
  if (extra.includes(origin)) return true;
  if (!host || !isLoopbackHost(host)) return false;
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && u.host === host.toLowerCase();
  } catch {
    return false;
  }
}

export function defaultRemoteAddress(c: Context): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    if (part.slice(0, i).trim() !== name) continue;
    try {
      return decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export interface AuthInput {
  authorization?: string;
  cookie?: string;
  queryToken?: string;
  remoteAddress?: string;
  /** Host header and the host of the request URL; every one must be loopback for the session token. */
  hosts: string[];
  origin?: string;
  /** The device cookie counts only on GET and HEAD. */
  method?: string;
}

export interface Authenticator {
  sessionToken: string;
  verifyDeviceToken?: (token: string) => Device | undefined;
  extraOrigins?: readonly string[];
}

export type AuthResult = { ok: true; principal: Principal } | { ok: false; status: 401 | 403; code: string };

export const isSafeMethod = (method: string | undefined): boolean => method === "GET" || method === "HEAD";

/**
 * Session token: only from loopback connections with a loopback Host. Cookie auth additionally needs the engine's
 * own (or an absent) Origin, because browsers attach cookies automatically (CSRF). Device tokens are bearer tokens
 * that browsers never attach on their own; the device cookie (the dashboard on a paired device) only reads (GET,
 * HEAD), so a forged cross-site request can change nothing with it.
 */
export function authenticate(a: Authenticator, req: AuthInput): AuthResult {
  const bearer = req.authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  const cookie = readCookie(req.cookie, SESSION_COOKIE);
  const deviceCookie = isSafeMethod(req.method) ? readCookie(req.cookie, DEVICE_COOKIE) : undefined;
  if (!bearer && (!cookie || !sameToken(cookie, a.sessionToken)) && deviceCookie) {
    const device = a.verifyDeviceToken?.(deviceCookie);
    if (device && !device.revoked) return { ok: true, principal: { kind: "device", device, via: "cookie" } };
  }
  const via = bearer ? "bearer" : cookie ? "cookie" : req.queryToken ? "query" : undefined;
  const token = bearer ?? cookie ?? req.queryToken;
  if (!token || !via) return { ok: false, status: 401, code: "unauthenticated" };

  if (sameToken(token, a.sessionToken)) {
    if (!isLoopbackAddress(req.remoteAddress) || !allLoopback(req.hosts)) return { ok: false, status: 403, code: "session-token-loopback-only" };
    if (via === "cookie" && req.origin && !isAllowedOrigin(req.origin, req.hosts[0], a.extraOrigins)) {
      return { ok: false, status: 403, code: "origin-not-allowed" };
    }
    return { ok: true, principal: { kind: "local", via } };
  }
  if (via === "cookie") return { ok: false, status: 401, code: "unauthenticated" };
  const device = a.verifyDeviceToken?.(token);
  if (device && !device.revoked) return { ok: true, principal: { kind: "device", device, via } };
  return { ok: false, status: 401, code: "unauthenticated" };
}

/** Fixed-window limiter for unauthenticated endpoints (pairing-code guessing). Expired windows are evicted. */
export function createRateLimiter(opts: { max: number; windowMs: number; now?: () => number; maxKeys?: number }) {
  const hits = new Map<string, { count: number; resetAt: number }>();
  const now = opts.now ?? Date.now;
  const maxKeys = opts.maxKeys ?? 10_000;
  const evict = (t: number) => {
    for (const [k, h] of hits) if (h.resetAt <= t) hits.delete(k);
    // Still full of live windows: drop the oldest (Map keeps insertion order) rather than everyone's history.
    for (const k of hits.keys()) {
      if (hits.size < maxKeys) break;
      hits.delete(k);
    }
  };
  return {
    allow(key: string): boolean {
      const t = now();
      const h = hits.get(key);
      if (!h || h.resetAt <= t) {
        if (h) hits.delete(key);
        if (hits.size >= maxKeys) evict(t);
        hits.set(key, { count: 1, resetAt: t + opts.windowMs });
        return true;
      }
      h.count++;
      return h.count <= opts.max;
    },
    size: () => hits.size,
  };
}

/** Caps concurrent streams per principal so one client cannot pin the engine with open SSE/MJPEG connections. */
export function createStreamLimiter(max: number) {
  const open = new Map<string, number>();
  return {
    acquire(key: string): (() => void) | undefined {
      const n = open.get(key) ?? 0;
      if (n >= max) return undefined;
      open.set(key, n + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const left = (open.get(key) ?? 1) - 1;
        if (left <= 0) open.delete(key);
        else open.set(key, left);
      };
    },
    count: (key: string) => open.get(key) ?? 0,
  };
}

export const principalKey = (p: Principal): string => (p.kind === "local" ? "local" : `device:${p.device.id}`);
