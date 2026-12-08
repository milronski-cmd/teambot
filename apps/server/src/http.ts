import type { Context, Hono } from "hono";
import { z } from "zod";
import { API_PREFIX, Api, type ApiResponse, type ApiRoutes, type Device } from "@teambot/contracts";
import type { AvailableServices, Services, ServiceName } from "./services.ts";

export type Principal = { kind: "local"; via: "bearer" | "cookie" | "query" } | { kind: "device"; device: Device; via: "bearer" | "cookie" | "query" };

export type AppEnv = { Variables: { principal?: Principal; remoteAddress?: string } };
export type AppContext = Context<AppEnv>;

export type ResponseValidation = "off" | "warn" | "strict";

export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly detail: unknown;
  constructor(status: number, code: string, detail?: unknown) {
    super(code);
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

export const notFound = (what: string): HttpError => new HttpError(404, "not-found", { what });
export const badRequest = (code: string, detail?: unknown): HttpError => new HttpError(400, code, detail);

/** Returns the service or throws 503 so a partly wired engine still serves the rest. */
export function need<K extends ServiceName>(services: AvailableServices, name: K): Services[K] {
  const s = services[name];
  if (!s) throw new HttpError(503, "service-unavailable", { service: name });
  return s as Services[K];
}

export function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw notFound(what);
  return value;
}

type Key = keyof ApiRoutes;
type BodyOf<K extends Key> = ApiRoutes[K] extends { body: infer B extends z.ZodType } ? z.output<B> : undefined;
type QueryOf<K extends Key> = ApiRoutes[K] extends { query: infer Q extends z.ZodType } ? z.output<Q> : undefined;

export interface RouteCtx<K extends Key> {
  c: AppContext;
  params: Record<string, string>;
  body: BodyOf<K>;
  query: QueryOf<K>;
  /** Undefined only on the public routes (health, pair). */
  principal: Principal | undefined;
}

export type RouteHandler<K extends Key> = (ctx: RouteCtx<K>) => ApiResponse<K> | Promise<ApiResponse<K>>;

export interface RouteOptions {
  /** Only the local session (loopback desktop/dashboard) may call it, not paired phones. */
  localOnly?: boolean;
}

const READ_ONLY_POSTS = new Set<Key>(["memorySearch", "draftAgent"]);

/** Registry of contract routes; createApp checks every key of Api is registered. */
export class Router {
  readonly registered = new Set<Key>();
  private readonly app: Hono<AppEnv>;
  private readonly validation: ResponseValidation;
  private readonly onMutation: ((key: Key, principal: Principal | undefined, params: Record<string, string>) => void) | undefined;

  constructor(app: Hono<AppEnv>, opts: { validation: ResponseValidation; onMutation?: (key: Key, principal: Principal | undefined, params: Record<string, string>) => void }) {
    this.app = app;
    this.validation = opts.validation;
    this.onMutation = opts.onMutation;
  }

  on<K extends Key>(key: K, handler: RouteHandler<K>, opts: RouteOptions = {}): void {
    const route = Api[key] as ApiRoutes[K] & { query?: z.ZodType; body?: z.ZodType };
    this.registered.add(key);
    this.app.on(route.method, API_PREFIX + route.path, async (c) => {
      const principal = c.get("principal");
      if (opts.localOnly && principal?.kind !== "local") throw new HttpError(403, "local-only");
      const query = route.query ? parseWith(route.query, c.req.query(), "invalid-query") : undefined;
      const body = route.body ? parseWith(route.body, await readJson(c), "invalid-body") : undefined;
      const params = c.req.param() as Record<string, string>;
      const result = await handler({ c, params, body: body as BodyOf<K>, query: query as QueryOf<K>, principal });
      const out = this.check(key, result);
      if (route.method !== "GET" && !READ_ONLY_POSTS.has(key)) this.onMutation?.(key, principal, params);
      return c.json(out as object);
    });
  }

  private check(key: Key, result: unknown): unknown {
    if (this.validation === "off") return result;
    const parsed = Api[key].response.safeParse(result);
    if (parsed.success) return parsed.data;
    if (this.validation === "strict") throw new HttpError(500, "response-invalid", { route: key, issues: parsed.error.issues });
    console.warn(`[server] response of ${key} does not match the contract`, parsed.error.issues.slice(0, 3));
    return result;
  }
}

export function parseWith<T extends z.ZodType>(schema: T, value: unknown, code: string): z.output<T> {
  const r = schema.safeParse(value);
  if (!r.success) throw badRequest(code, r.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })));
  return r.data;
}

export async function readJson(c: AppContext): Promise<unknown> {
  const text = await c.req.text();
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest("invalid-json");
  }
}

/** Maps thrown errors to JSON responses. Never echoes request bodies (they may hold secrets). */
export function errorResponse(c: Context, err: unknown): Response {
  if (err instanceof HttpError) {
    return c.json({ error: err.code, ...(err.detail === undefined ? {} : { detail: err.detail }) }, err.status as 400);
  }
  if (err instanceof z.ZodError) {
    return c.json({ error: "invalid", detail: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
  }
  const status = typeof (err as { status?: unknown })?.status === "number" ? (err as { status: number }).status : 500;
  if (status >= 400 && status < 500) {
    return c.json({ error: (err as Error).message || "request-failed" }, status as 400);
  }
  console.error("[server] request failed", err instanceof Error ? err.stack ?? err.message : err);
  return c.json({ error: "internal" }, 500);
}
