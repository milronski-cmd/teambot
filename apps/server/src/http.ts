import type { Context, Hono } from "hono";
import { z } from "zod";
import { API_PREFIX, Api, ServiceError, actor, errorStatus, type ApiResponse, type ApiRoutes, type Device } from "@teambot/contracts";
import type { AvailableServices, Services, ServiceName } from "./services.ts";

export type Principal = { kind: "local"; via: "bearer" | "cookie" | "query" } | { kind: "device"; device: Device; via: "bearer" | "cookie" | "query" };

/** How the remote-access gate let a request in: from this PC, with a paired device's token, or tokenless for pairing. */
export type Access = "local" | "device" | "pairing";

export type AppEnv = { Variables: { remoteAddress?: string; access?: Access } };
export type AppContext = Context<AppEnv>;

export type ResponseValidation = "off" | "warn" | "strict";

/** Route auth from the Api table: "local" = local session only, "public" = no credentials, default = session or device. */
export type AuthMode = "local" | "public" | undefined;

/** ServiceError with optional machine-readable detail (validation issues); never carries request bodies. */
export class ApiError extends ServiceError {
  readonly detail: unknown;
  constructor(code: string, status: number, message?: string, detail?: unknown) {
    super(code, status, message);
    this.name = "ApiError";
    this.detail = detail;
  }
}

export const badRequest = (code: string, message?: string, detail?: unknown): ApiError => new ApiError(code, 400, message, detail);
export const notFound = (what: string): ApiError => new ApiError("not-found", 404, `${what} not found`, { what });

/** Returns the service or throws 503 so a partly wired engine still serves the rest. */
export function need<K extends ServiceName>(services: AvailableServices, name: K): NonNullable<Services[K]> {
  const s = services[name];
  if (!s) throw new ApiError("service-unavailable", 503, `${name} is not available`, { service: name });
  return s as NonNullable<Services[K]>;
}

export function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw notFound(what);
  return value;
}

/** Contract actor for a principal: "user" for the local session, "user:<deviceId>" for a paired phone. */
export function actorOf(p: Principal | undefined): string {
  if (!p) return actor.system("server");
  return p.kind === "local" ? actor.user : actor.device(p.device.id);
}

type Key = keyof ApiRoutes;
type BodyOf<K extends Key> = ApiRoutes[K] extends { body: infer B extends z.ZodType } ? z.output<B> : undefined;
type QueryOf<K extends Key> = ApiRoutes[K] extends { query: infer Q extends z.ZodType } ? z.output<Q> : undefined;
type ParamsOf<K extends Key> = ApiRoutes[K] extends { params: infer P extends z.ZodType } ? z.output<P> : Record<string, never>;

export interface RouteCtx<K extends Key> {
  c: AppContext;
  params: ParamsOf<K>;
  body: BodyOf<K>;
  query: QueryOf<K>;
  /** Undefined only on public routes called without valid credentials. */
  principal: Principal | undefined;
}

export type RouteHandler<K extends Key> = (ctx: RouteCtx<K>) => ApiResponse<K> | Promise<ApiResponse<K>>;

/** Resolves the caller. `required` false: a missing or invalid credential yields undefined instead of an error. */
export type Authenticate = (c: AppContext, opts: { required: boolean; allowQueryToken?: boolean }) => Principal | undefined;

export interface RouterOptions {
  validation: ResponseValidation;
  authenticate: Authenticate;
  /** Called after every successful mutating route that is not self-audited. */
  onMutation?: (key: Key, principal: Principal | undefined, params: Record<string, string>) => void;
}

/** Routes that change nothing, or audit themselves (kill switch, shutdown), or would flood the audit log. */
const NOT_AUDITED = new Set<Key>(["memorySearch", "draftAgent", "presence", "hook", "stopAll", "resumeAll", "shutdown", "pair", "dashboardSession"]);

/** Hono path syntax where the contract's ":param" must span several segments (webhook paths like "github/push"). */
const HONO_PATHS: Partial<Record<Key, string>> = { hook: "/hooks/:path{.+}" };

/** Registry of contract routes; createApp checks that every key of Api is registered. */
export class Router {
  readonly registered = new Set<Key>();
  private readonly app: Hono<AppEnv>;
  private readonly opts: RouterOptions;

  constructor(app: Hono<AppEnv>, opts: RouterOptions) {
    this.app = app;
    this.opts = opts;
  }

  on<K extends Key>(key: K, handler: RouteHandler<K>): void {
    const route = Api[key] as ApiRoutes[K] & { query?: z.ZodType; body?: z.ZodType; params?: z.ZodType; auth?: AuthMode };
    this.registered.add(key);
    this.app.on(route.method, API_PREFIX + (HONO_PATHS[key] ?? route.path), async (c) => {
      const principal = this.opts.authenticate(c, { required: route.auth !== "public" });
      if (route.auth === "local" && principal?.kind !== "local") throw new ApiError("local-only", 403, "only the local session may do this");
      const rawParams = c.req.param() as Record<string, string>;
      const params = route.params ? parseWith(route.params, rawParams, "invalid-params") : {};
      const query = route.query ? parseWith(route.query, c.req.query(), "invalid-query") : undefined;
      const body = route.body ? parseWith(route.body, await readJson(c), "invalid-body") : undefined;
      const result = await handler({ c, params: params as ParamsOf<K>, body: body as BodyOf<K>, query: query as QueryOf<K>, principal });
      const out = this.check(key, result);
      if (route.method !== "GET" && !NOT_AUDITED.has(key)) this.opts.onMutation?.(key, principal, rawParams);
      return c.json(out as object);
    });
  }

  private check(key: Key, result: unknown): unknown {
    if (this.opts.validation === "off") return result;
    const parsed = Api[key].response.safeParse(result);
    if (parsed.success) return parsed.data;
    if (this.opts.validation === "strict") throw new ApiError("response-invalid", 500, `response of ${key} does not match the contract`, { route: key, issues: parsed.error.issues });
    console.warn(`[server] response of ${key} does not match the contract`, parsed.error.issues.slice(0, 3));
    return result;
  }
}

export function parseWith<T extends z.ZodType>(schema: T, value: unknown, code: string): z.output<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw badRequest(code, "the request does not match the API contract", issues(r.error));
  return r.data;
}

const issues = (e: z.ZodError) => e.issues.map((i) => ({ path: i.path.join("."), message: i.message }));

/** JSON body; `__proto__` keys are refused because record schemas would turn them into a prototype. */
export async function readJson(c: AppContext): Promise<unknown> {
  const text = await c.req.text();
  if (text.trim() === "") return undefined;
  let protoKey = false;
  let value: unknown;
  try {
    value = JSON.parse(text, (k, v: unknown) => {
      if (k === "__proto__") protoKey = true;
      return v;
    });
  } catch {
    throw badRequest("invalid-json", "the request body is not valid JSON");
  }
  if (protoKey) throw badRequest("invalid-key", "the key __proto__ is not allowed");
  return value;
}

/**
 * Maps thrown errors to `{ error: code, message }` with the error's 4xx status (errorStatus from contracts);
 * everything else is a 500 without details. Never echoes request bodies (they may hold secrets).
 */
export function errorResponse(c: Context, err: unknown): Response {
  if (err instanceof z.ZodError) return c.json({ error: "invalid", message: "invalid data", detail: issues(err) }, 400);
  const status = err instanceof ApiError ? err.status : errorStatus(err);
  if (status >= 400 && status < 600 && status !== 500) {
    const e = err as { code: string; message?: string; detail?: unknown };
    const body: Record<string, unknown> = { error: e.code, message: e.message || e.code };
    if (err instanceof ApiError && err.detail !== undefined) body.detail = err.detail;
    return c.json(body, status as 400);
  }
  console.error("[server] request failed", err instanceof Error ? err.stack ?? err.message : err);
  return c.json({ error: "internal", message: "internal error" }, 500);
}
