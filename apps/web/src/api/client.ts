import type { z } from "zod";
import { Api, API_PREFIX, type ApiResponse, type ApiRoutes } from "@teambot/contracts";

export type ApiKey = keyof ApiRoutes;
type RouteOf<K extends ApiKey> = ApiRoutes[K];
type BodyOf<K extends ApiKey> = RouteOf<K> extends { body: infer B extends z.ZodType } ? z.input<B> : never;
type QueryOf<K extends ApiKey> = RouteOf<K> extends { query: infer Q extends z.ZodType } ? z.input<Q> : never;

/** Path parameters are named after the `:segments` of the route path (e.g. `{ id }` for `/agents/:id`). */
export type ApiInput<K extends ApiKey> = {
  params?: Record<string, string>;
  signal?: AbortSignal;
} & ([BodyOf<K>] extends [never] ? { body?: undefined } : undefined extends BodyOf<K> ? { body?: BodyOf<K> } : { body: BodyOf<K> }) &
  ([QueryOf<K>] extends [never] ? { query?: undefined } : { query?: QueryOf<K> });

type NeedsInput<K extends ApiKey> = [BodyOf<K>] extends [never] ? false : undefined extends BodyOf<K> ? false : true;
export type ApiArgs<K extends ApiKey> = NeedsInput<K> extends true ? [input: ApiInput<K>] : [input?: ApiInput<K>];

/** One request as it leaves the client: route key, method, resolved path (without prefix), query and validated body. */
export interface ApiRequest {
  key: ApiKey;
  method: ApiRoutes[ApiKey]["method"];
  path: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
}

/** Sends a request and returns the decoded JSON body. HTTP and the mock layer both implement it. */
export type Transport = (req: ApiRequest) => Promise<unknown>;

export class ApiError extends Error {
  readonly status: number;
  readonly key: ApiKey;
  readonly kind: "http" | "contract" | "input" | "network";
  /** Machine-readable error code from the server body ({ error: code, message }). */
  readonly code: string | undefined;
  constructor(key: ApiKey, kind: ApiError["kind"], status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.key = key;
    this.kind = kind;
    this.status = status;
    this.code = code;
  }
}

export interface ApiClient {
  call<K extends ApiKey>(key: K, ...args: ApiArgs<K>): Promise<ApiResponse<K>>;
}

export function resolvePath(key: ApiKey, template: string, params: Record<string, string> = {}): string {
  return template.replace(/:([A-Za-z_]+)/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined || value === "") throw new ApiError(key, "input", 0, `missing path parameter "${name}"`);
    if (value === "." || value === "..") throw new ApiError(key, "input", 0, `invalid path parameter "${name}"`);
    return encodeURIComponent(value);
  });
}

function toQuery(query: unknown): Record<string, string> | undefined {
  if (!query || typeof query !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== "") out[k] = String(v);
  return Object.keys(out).length ? out : undefined;
}

/**
 * Typed client over the shared `Api` route table. Request bodies are validated (and defaults applied) before they leave;
 * responses are parsed with the route's response schema so a server that drifts from the contract fails loudly here.
 */
export function createApiClient(deps: { transport: Transport; validateResponses?: boolean }): ApiClient {
  const validate = deps.validateResponses ?? true;
  return {
    async call(key, ...args) {
      const route = Api[key] as ApiRoutes[ApiKey];
      const input = (args[0] ?? {}) as { params?: Record<string, string>; body?: unknown; query?: unknown; signal?: AbortSignal };
      const path = resolvePath(key, route.path, input.params);
      let body: unknown;
      if ("body" in route && route.body) {
        const parsed = route.body.safeParse(input.body);
        if (!parsed.success) throw new ApiError(key, "input", 0, `invalid request body: ${parsed.error.message}`);
        body = parsed.data;
      }
      const req: ApiRequest = { key, method: route.method, path };
      if (input.params) req.params = input.params;
      const query = toQuery(input.query);
      if (query) req.query = query;
      if (body !== undefined) req.body = body;
      if (input.signal) req.signal = input.signal;
      const raw = await deps.transport(req);
      if (!validate) return raw as never;
      const out = route.response.safeParse(raw);
      if (!out.success) throw new ApiError(key, "contract", 0, `response does not match the contract: ${out.error.message}`);
      return out.data as never;
    },
  };
}

export interface HttpTransportDeps {
  /** Origin of the TeamBot server; empty for same origin (the dashboard is served by apps/server). */
  baseUrl?: string;
  /** Local session token (desktop shell) or device token (phone). */
  token?: string | (() => string | undefined);
  fetch?: typeof fetch;
}

export function httpTransport(deps: HttpTransportDeps = {}): Transport {
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const base = (deps.baseUrl ?? "").replace(/\/$/, "");
  return async (req) => {
    const qs = req.query ? `?${new URLSearchParams(req.query).toString()}` : "";
    const headers: Record<string, string> = { accept: "application/json" };
    const token = typeof deps.token === "function" ? deps.token() : deps.token;
    if (token) headers.authorization = `Bearer ${token}`;
    const init: RequestInit = { method: req.method, headers, credentials: "same-origin" };
    if (req.body !== undefined) {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(req.body);
    }
    if (req.signal) init.signal = req.signal;
    let res: Response;
    try {
      res = await doFetch(`${base}${API_PREFIX}${req.path}${qs}`, init);
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      throw new ApiError(req.key, "network", 0, err instanceof Error ? err.message : String(err));
    }
    const text = await res.text();
    let json: unknown = undefined;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
    }
    if (!res.ok) {
      const { error, message } = (json && typeof json === "object" ? json : {}) as { error?: unknown; message?: unknown };
      const code = typeof error === "string" ? error : undefined;
      const text = typeof message === "string" && message ? message : (code ?? `${res.status} ${res.statusText}`);
      throw new ApiError(req.key, "http", res.status, text, code);
    }
    return json;
  };
}
