import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { serveStatic } from "@hono/node-server/serve-static";
import { API_PREFIX, Api, LiveRoutes, systemClock, type ApiRoutes, type Clock } from "@teambot/contracts";
import {
  authenticate,
  createRateLimiter,
  createStreamLimiter,
  defaultRemoteAddress,
  isAllowedOrigin,
  principalKey,
  requestHosts,
} from "./auth.ts";
import { dashboardLockPage } from "./dashboard-lock.ts";
import type { Locale } from "./i18n.ts";
import { ApiError, Router, actorOf, errorResponse, need, parseWith, type AppEnv, type Authenticate, type Principal, type ResponseValidation } from "./http.ts";
import { mjpegResponse } from "./mjpeg.ts";
import type { NetworkAccess } from "./network.ts";
import { remoteGate } from "./remote-access.ts";
import { registerRoutes } from "./routes.ts";
import type { AvailableServices } from "./services.ts";
import { DEFAULT_STREAM_OPTIONS, eventStream, type EventStreamOptions } from "./sse.ts";

export interface AppDeps {
  services: AvailableServices;
  /** Local session token (see createSessionToken). */
  sessionToken: string;
  version?: string;
  now?: Clock;
  /** Epoch ms; default now(). */
  startedAt?: number;
  /** TEAMBOT_HOME (GET /evals/latest reads its reports). */
  home?: string;
  /** prompts/, templates/, skills/ and, in the installed app, licenses/ (GET /licenses). */
  resourcesDir?: string;
  /** Built dashboard (apps/web/dist); served at / when the folder exists. */
  webDistDir?: string;
  /** Origins allowed for CORS and cookie auth besides the engine's own (the Vite dev server). */
  extraOrigins?: string[];
  /** GET /api/v1/session hands the session token to loopback callers. Default true. */
  allowLoopbackBootstrap?: boolean;
  /** "strict" turns contract drift into a 500 (tests); "warn" logs it; default "off". */
  responseValidation?: ResponseValidation;
  stream?: Partial<EventStreamOptions>;
  /** Open SSE + live-view streams per principal (local session or one device). Default 16. */
  maxStreamsPerPrincipal?: number;
  /** Ends open SSE and live-view streams on shutdown. */
  shutdownSignal?: AbortSignal;
  /** Called by POST /api/v1/system/shutdown (local session only). */
  onShutdownRequest?: () => void;
  remoteAddress?: (c: Context) => string | undefined;
  maxBodyBytes?: number;
  /** Settings.network.enabled; default read from the settings service (off without one). */
  networkAccess?: () => boolean;
  /** The extra listeners for phones (engine.ts); GET /network and the pairing QR read it, saving settings syncs it. */
  network?: Pick<NetworkAccess, "sync" | "status" | "urls">;
}

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const s = deps.services;
  const app = new Hono<AppEnv>();
  const now = deps.now ?? systemClock;
  const remote = deps.remoteAddress ?? defaultRemoteAddress;
  const personLocale = (): Locale => {
    try {
      return s.settings?.get().locale ?? "nl";
    } catch {
      return "nl";
    }
  };
  const extraOrigins = deps.extraOrigins ?? [];
  const streamOpts: EventStreamOptions = { ...DEFAULT_STREAM_OPTIONS, ...deps.stream };
  if (deps.shutdownSignal) streamOpts.shutdownSignal = deps.shutdownSignal;
  const streams = createStreamLimiter(deps.maxStreamsPerPrincipal ?? 16);
  const verifyDeviceToken = s.gateway ? (t: string) => s.gateway!.verifyDeviceToken(t) : undefined;
  const web = deps.webDistDir && existsSync(join(deps.webDistDir, "index.html")) ? deps.webDistDir : undefined;

  app.onError((err, c) => errorResponse(c, err));
  app.notFound((c) => c.json({ error: "not-found", message: "no such route" }, 404));

  app.use("*", remoteGate({
    networkAccess: deps.networkAccess ?? (() => s.settings?.get().network.enabled === true),
    remoteAddress: remote,
    anonLimiter: createRateLimiter({ max: 60, windowMs: 60_000, now: () => now().getTime() }),
    ...(verifyDeviceToken ? { verifyDeviceToken } : {}),
    ...(web ? { lockedPage: dashboardLockPage(personLocale) } : {}),
    locale: personLocale,
  }));

  app.use(`${API_PREFIX}/*`, cors({
    origin: (origin, c) => (isAllowedOrigin(origin, requestHosts(c)[0], extraOrigins) ? origin : null),
    credentials: true,
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowHeaders: ["Authorization", "Content-Type", "Last-Event-ID"],
    maxAge: 600,
  }));
  app.use(`${API_PREFIX}/*`, bodyLimit({ maxSize: deps.maxBodyBytes ?? 1024 * 1024, onError: (c) => c.json({ error: "body-too-large", message: "the request body is too large" }, 413) }));

  const authn: Authenticate = (c, opts) => {
    const res = authenticate(
      { sessionToken: deps.sessionToken, extraOrigins, ...(verifyDeviceToken ? { verifyDeviceToken } : {}) },
      {
        authorization: c.req.header("authorization"),
        cookie: c.req.header("cookie"),
        queryToken: opts.allowQueryToken ? c.req.query("access_token") : undefined,
        remoteAddress: c.get("remoteAddress"),
        hosts: requestHosts(c),
        origin: c.req.header("origin"),
        method: c.req.method,
      },
    );
    if (res.ok) return res.principal;
    if (opts.required) throw new ApiError(res.code, res.status, res.status === 401 ? "sign in first" : "not allowed from here");
    return undefined;
  };

  /** Streams are long-lived: cap them per principal and release the slot when the stream ends. */
  const openStream = (principal: Principal): (() => void) => {
    const release = streams.acquire(principalKey(principal));
    if (!release) throw new ApiError("too-many-streams", 429, "too many open live streams");
    return release;
  };

  app.get(API_PREFIX + LiveRoutes.events.path, (c) => {
    const principal = authn(c, { required: true, allowQueryToken: true })!;
    const q = parseWith(LiveRoutes.events.query, c.req.query(), "invalid-query");
    const release = openStream(principal);
    return eventStream(c, s.bus, { ...streamOpts, ...(q.types ? { types: q.types } : {}), onClose: release });
  });
  app.get(API_PREFIX + LiveRoutes.computerLive.path, (c) => {
    const principal = authn(c, { required: true, allowQueryToken: true })!;
    parseWith(LiveRoutes.computerLive.query, c.req.query(), "invalid-query");
    const computer = need(s, "computer");
    const agentId = c.req.param("agentId") ?? "";
    const release = openStream(principal);
    return mjpegResponse((signal) => computer.screencast(agentId, signal), { signals: [c.req.raw.signal, deps.shutdownSignal], onClose: release });
  });
  app.get(API_PREFIX + LiveRoutes.stationLive.path, (c) => {
    const principal = authn(c, { required: true, allowQueryToken: true })!;
    if (LiveRoutes.stationLive.auth === "local" && principal.kind !== "local") throw new ApiError("local-only", 403, "only the local session may do this");
    parseWith(LiveRoutes.stationLive.query, c.req.query(), "invalid-query");
    const computer = need(s, "computer");
    const loginId = c.req.param("id") ?? "";
    const release = openStream(principal);
    return mjpegResponse((signal) => computer.stationScreencast(loginId, signal), { signals: [c.req.raw.signal, deps.shutdownSignal], onClose: release });
  });

  const router = new Router(app, {
    validation: deps.responseValidation ?? "off",
    authenticate: authn,
    onMutation: (key, principal, params) => {
      try {
        s.audit?.append(actorOf(principal), `api.${key}`, params.id, params.action ? { action: params.action } : {});
      } catch (err) {
        console.error("[server] audit append failed", err instanceof Error ? err.message : err);
      }
    },
  });
  registerRoutes(router, {
    services: s,
    version: deps.version ?? "0.0.0",
    now,
    startedAt: deps.startedAt ?? now().getTime(),
    sessionToken: deps.sessionToken,
    extraOrigins,
    pairLimiter: createRateLimiter({ max: 10, windowMs: 10 * 60_000, now: () => now().getTime() }),
    hookLimiter: createRateLimiter({ max: 120, windowMs: 60_000, now: () => now().getTime() }),
    ...(deps.allowLoopbackBootstrap !== undefined ? { allowLoopbackBootstrap: deps.allowLoopbackBootstrap } : {}),
    ...(deps.home ? { home: deps.home } : {}),
    ...(deps.resourcesDir ? { resourcesDir: deps.resourcesDir } : {}),
    ...(deps.onShutdownRequest ? { onShutdownRequest: deps.onShutdownRequest } : {}),
    ...(deps.network ? { network: deps.network } : {}),
  });
  const missing = (Object.keys(Api) as (keyof ApiRoutes)[]).filter((k) => !router.registered.has(k));
  if (missing.length > 0) throw new Error(`contract routes without handler: ${missing.join(", ")}`);

  if (web) mountWeb(app, web);
  return app;
}

/** Static dashboard + SPA fallback; API paths never fall through to index.html. */
function mountWeb(app: Hono<AppEnv>, root: string): void {
  const index = () => readFileSync(join(root, "index.html"), "utf8");
  // Only to this PC (loopback, under a loopback host name: DNS rebinding) or a paired device (remoteGate).
  app.use("*", async (c, next) => (c.get("access") === "local" || c.get("access") === "device" ? next() : c.text("forbidden", 403)));
  app.use("*", serveStatic({ root }));
  app.get("*", (c) => {
    if (c.req.path.startsWith("/api/")) return c.json({ error: "not-found", message: "no such route" }, 404);
    c.header("Cache-Control", "no-cache");
    return c.html(index());
  });
}
