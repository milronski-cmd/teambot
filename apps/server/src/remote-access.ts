import type { Context, MiddlewareHandler } from "hono";
import { API_PREFIX, Api, type Device } from "@teambot/contracts";
import { DEVICE_COOKIE, isLocalRequest, isSafeMethod, readCookie, requestHosts } from "./auth.ts";
import type { AppEnv } from "./http.ts";
import { requestedLocale, translatorFor, type Locale } from "./i18n.ts";

export interface RemoteGateDeps {
  /** Settings.network.enabled: off refuses every request that is not from this PC. */
  networkAccess: () => boolean;
  remoteAddress: (c: Context) => string | undefined;
  verifyDeviceToken?: (token: string) => Device | undefined;
  /** Tokenless requests from other hosts (the pairing routes and refused requests), per address. */
  anonLimiter: { allow(key: string): boolean };
  /** Answer to a page request from another host without a device (the dashboard's sign-in page). */
  lockedPage?: (c: Context<AppEnv>) => Response | Promise<Response>;
  /** Settings.locale: the language of a refusal when the device asks for neither Dutch nor English. */
  locale?: () => Locale;
}

/** What a phone needs before it has a device token: find the engine and pair. */
const PAIRING_ROUTES = new Set([`GET ${API_PREFIX}${Api.health.path}`, `GET ${API_PREFIX}${Api.hello.path}`, `POST ${API_PREFIX}${Api.pair.path}`]);

const isApiPath = (path: string) => path === API_PREFIX || path.startsWith(`${API_PREFIX}/`);

function refuse(c: Context<AppEnv>, d: RemoteGateDeps, api: boolean, status: 401 | 403 | 429, code: string, key: string): Response {
  c.header("Cache-Control", "no-store");
  const message = translatorFor(requestedLocale(c.req.header("accept-language")) ?? d.locale?.() ?? "nl")(key);
  return api ? c.json({ error: code, message }, status) : c.text(message, status);
}

/**
 * A paired device's token from the Authorization header, or from the device cookie on GET and HEAD (the dashboard in
 * the device's web view). Never from the URL: tokens in URLs end up in logs.
 */
function deviceOf(c: Context<AppEnv>, verify: RemoteGateDeps["verifyDeviceToken"]): Device | undefined {
  const bearer = c.req.header("authorization")?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
  const token = bearer || (isSafeMethod(c.req.method) ? readCookie(c.req.header("cookie"), DEVICE_COOKIE) : undefined);
  if (!token || !verify) return undefined;
  const device = verify(token);
  return device && !device.revoked ? device : undefined;
}

/**
 * The first middleware of the app, for every path (API, streams and dashboard). Requests from this PC pass
 * unchanged. Requests from other hosts are refused while network access is off; with it on they need a paired
 * device token, except the pairing routes. Route auth (authenticate) still applies after this: a device token
 * never opens a "local" route, and the session token never works from another host.
 */
export function remoteGate(d: RemoteGateDeps): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const remote = d.remoteAddress(c);
    c.set("remoteAddress", remote);
    if (isLocalRequest(remote, requestHosts(c))) {
      c.set("access", "local");
      return next();
    }
    const api = isApiPath(c.req.path);
    if (!d.networkAccess()) return refuse(c, d, api, 403, "network-access-off", "remote.networkOff");
    if (deviceOf(c, d.verifyDeviceToken)) {
      c.set("access", "device");
      return next();
    }
    if (!d.anonLimiter.allow(remote ?? "unknown")) return refuse(c, d, api, 429, "rate-limited", "remote.rateLimited");
    if (PAIRING_ROUTES.has(`${c.req.method} ${c.req.path}`)) {
      c.set("access", "pairing");
      return next();
    }
    if (!api && (c.req.method === "GET" || c.req.method === "HEAD") && d.lockedPage) return d.lockedPage(c);
    return refuse(c, d, api, 401, "unauthenticated", "remote.pairFirst");
  };
}
