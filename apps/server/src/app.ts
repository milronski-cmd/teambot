import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Hono, type Context } from "hono";
import { cors } from "hono/cors";
import { bodyLimit } from "hono/body-limit";
import { serveStatic } from "@hono/node-server/serve-static";
import { API_PREFIX, Api, type ApiRoutes } from "@teambot/contracts";
import { authenticate, createRateLimiter, defaultRemoteAddress, isLoopbackAddress, isLoopbackHost, isLoopbackOrigin, SESSION_COOKIE } from "./auth.ts";
import { HttpError, Router, errorResponse, type AppEnv, type ResponseValidation } from "./http.ts";
import { actorOf, registerRoutes } from "./routes.ts";
import type { AvailableServices } from "./services.ts";
import { DEFAULT_STREAM_OPTIONS, eventStream, type EventStreamOptions } from "./sse.ts";
import { stopAll } from "./stop-all.ts";

export interface AppDeps {
  services: AvailableServices;
  /** Local session token (see createSessionToken). */
  sessionToken: string;
  version?: string;
  startedAt?: number;
  /** Built dashboard (apps/web/dist); served at / when the folder exists. */
  webDistDir?: string;
  /** Extra origins allowed for CORS and cookie auth besides http(s)://localhost|127.x|[::1]. */
  extraOrigins?: string[];
  /** GET /api/v1/session hands the session token to loopback callers. Default true. */
  allowLoopbackBootstrap?: boolean;
  /** "strict" turns contract drift into a 500 (tests); "warn" logs it; default "off". */
  responseValidation?: ResponseValidation;
  stream?: Partial<EventStreamOptions>;
  /** Ends open SSE streams on shutdown. */
  shutdownSignal?: AbortSignal;
  /** Called by POST /api/v1/system/shutdown (local session only). */
  onShutdownRequest?: () => void;
  remoteAddress?: (c: Context) => string | undefined;
  maxBodyBytes?: number;
}

/** Non-contract routes. CONTRACT-PROPOSAL: add session, stopAll and shutdown to Api in api.ts. */
export const EXTRA_ROUTES = {
  session: { method: "GET", path: "/session" },
  events: { method: "GET", path: "/events" },
  stopAll: { method: "POST", path: "/stop-all" },
  shutdown: { method: "POST", path: "/system/shutdown" },
} as const;

const PUBLIC = new Set([`GET ${API_PREFIX}/health`, `POST ${API_PREFIX}/devices/pair`, `GET ${API_PREFIX}${EXTRA_ROUTES.session.path}`]);

export function createApp(deps: AppDeps): Hono<AppEnv> {
  const s = deps.services;
  const app = new Hono<AppEnv>();
  const remote = deps.remoteAddress ?? defaultRemoteAddress;
  const extraOrigins = deps.extraOrigins ?? [];
  const streamOpts: EventStreamOptions = { ...DEFAULT_STREAM_OPTIONS, ...deps.stream };
  if (deps.shutdownSignal) streamOpts.shutdownSignal = deps.shutdownSignal;

  app.onError((err, c) => errorResponse(c, err));
  app.notFound((c) => c.json({ error: "not-found" }, 404));

  app.use(`${API_PREFIX}/*`, cors({
    origin: (origin) => (isLoopbackOrigin(origin, extraOrigins) ? origin : null),
    credentials: true,
    allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
    allowHeaders: ["Authorization", "Content-Type", "Last-Event-ID"],
    maxAge: 600,
  }));
  app.use(`${API_PREFIX}/*`, bodyLimit({ maxSize: deps.maxBodyBytes ?? 1024 * 1024, onError: (c) => c.json({ error: "body-too-large" }, 413) }));

  app.use(`${API_PREFIX}/*`, async (c, next) => {
    c.set("remoteAddress", remote(c));
    if (c.req.method === "OPTIONS" || PUBLIC.has(`${c.req.method} ${c.req.path}`)) return next();
    const isEvents = c.req.method === "GET" && c.req.path === API_PREFIX + EXTRA_ROUTES.events.path;
    const res = authenticate(
      { sessionToken: deps.sessionToken, verifyDeviceToken: s.gateway ? (t) => s.gateway!.verifyDeviceToken(t) : undefined, extraOrigins },
      {
        authorization: c.req.header("authorization"),
        cookie: c.req.header("cookie"),
        queryToken: isEvents ? c.req.query("access_token") : undefined,
        remoteAddress: c.get("remoteAddress"),
        host: c.req.header("host"),
        origin: c.req.header("origin"),
      },
    );
    if (!res.ok) return c.json({ error: res.code }, res.status);
    c.set("principal", res.principal);
    return next();
  });

  // Bootstrap for the dashboard in a plain browser: loopback connection, loopback Host (DNS rebinding)
  // and no foreign Origin. The token is the same one any process of this user can read from disk.
  app.get(API_PREFIX + EXTRA_ROUTES.session.path, (c) => {
    if (deps.allowLoopbackBootstrap === false) throw new HttpError(403, "bootstrap-disabled");
    const origin = c.req.header("origin");
    if (!isLoopbackAddress(c.get("remoteAddress")) || !isLoopbackHost(c.req.header("host")) || (origin && !isLoopbackOrigin(origin, extraOrigins))) {
      throw new HttpError(403, "loopback-only");
    }
    c.header("Set-Cookie", `${SESSION_COOKIE}=${encodeURIComponent(deps.sessionToken)}; Path=/; HttpOnly; SameSite=Strict`);
    c.header("Cache-Control", "no-store");
    return c.json({ token: deps.sessionToken });
  });

  app.get(API_PREFIX + EXTRA_ROUTES.events.path, (c) => eventStream(c, s.bus, streamOpts));

  app.post(API_PREFIX + EXTRA_ROUTES.stopAll.path, async (c) => c.json(await stopAll(s, actorOf(c.get("principal")))));

  app.post(API_PREFIX + EXTRA_ROUTES.shutdown.path, (c) => {
    if (c.get("principal")?.kind !== "local") throw new HttpError(403, "local-only");
    if (!deps.onShutdownRequest) throw new HttpError(501, "not-implemented");
    s.audit?.append(actorOf(c.get("principal")), "engine.shutdown");
    setTimeout(deps.onShutdownRequest, 50).unref?.();
    return c.json({ ok: true });
  });

  const router = new Router(app, {
    validation: deps.responseValidation ?? "off",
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
    startedAt: deps.startedAt ?? Date.now(),
    pairLimiter: createRateLimiter({ max: 10, windowMs: 10 * 60_000 }),
  });
  const missing = (Object.keys(Api) as (keyof ApiRoutes)[]).filter((k) => !router.registered.has(k));
  if (missing.length > 0) throw new Error(`contract routes without handler: ${missing.join(", ")}`);

  if (deps.webDistDir && existsSync(join(deps.webDistDir, "index.html"))) mountWeb(app, deps.webDistDir);
  return app;
}

/** Static dashboard + SPA fallback; API paths never fall through to index.html. */
function mountWeb(app: Hono<AppEnv>, root: string): void {
  const index = () => readFileSync(join(root, "index.html"), "utf8");
  // Same DNS-rebinding guard as the API: the dashboard is only served under a loopback host name.
  app.use("*", async (c, next) => (isLoopbackHost(c.req.header("host")) ? next() : c.text("forbidden", 403)));
  app.use("*", serveStatic({ root }));
  app.get("*", (c) => {
    if (c.req.path.startsWith("/api/")) return c.json({ error: "not-found" }, 404);
    c.header("Cache-Control", "no-cache");
    return c.html(index());
  });
}
