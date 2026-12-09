import { decodeBody } from "./charset.ts";
import { assertPublicHost, BlockedAddressError, createGuardedFetch, type FetchFn, type NetworkPolicy } from "./net.ts";

export type { FetchFn } from "./net.ts";

export const USER_AGENT = "TeamBot/5";
const MAX_REDIRECTS = 5;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export interface HttpOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface HttpResult {
  status: number;
  /** Final URL after redirects. */
  url: string;
  contentType: string;
  text: string;
  truncated: boolean;
}

/** blocked = refused by the network policy (see NetworkPolicy); status = the server answered outside 2xx. */
export type HttpErrorReason = "invalid-url" | "blocked" | "network" | "status" | "redirect" | "too-large" | "invalid-json";

/** `status` is the remote HTTP status (0 when there was no answer), never an API status for TeamBot's own callers. */
export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  readonly reason: HttpErrorReason;
  constructor(url: string, status: number, reason: HttpErrorReason, message?: string) {
    super(message ?? `HTTP ${status} for ${url}`);
    this.name = "HttpError";
    this.status = status;
    this.url = url;
    this.reason = reason;
  }
}

export interface HttpClient {
  getText(url: string, opts?: HttpOptions): Promise<HttpResult>;
  getJson<T = unknown>(url: string, opts?: HttpOptions): Promise<T>;
  /** application/x-www-form-urlencoded POST with a JSON answer (OAuth token endpoints). */
  postForm<T = unknown>(url: string, form: Record<string, string>, opts?: HttpOptions): Promise<T>;
}

export interface HttpClientOptions {
  /** Transport; default a node:http(s) transport that re-checks the address at connect time. */
  fetch?: FetchFn;
  network?: NetworkPolicy;
  timeoutMs?: number;
  maxBytes?: number;
}

function lowerKeys(h: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(h ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
}

/**
 * HTTP with a timeout, a body size cap, a neutral user agent and the network policy. Only http(s); responses outside
 * 2xx throw HttpError. Redirects are followed here (at most 5), so every hop passes the address check, and the
 * Authorization and Cookie headers are dropped when a redirect leaves the origin.
 */
export function createHttpClient(opts: HttpClientOptions = {}): HttpClient {
  const network = opts.network ?? {};
  const fetchFn = opts.fetch ?? createGuardedFetch(network);

  const request = async (method: "GET" | "POST", url: string, o: HttpOptions & { body?: string }): Promise<HttpResult> => {
    let current: URL;
    try {
      current = new URL(url);
    } catch {
      throw new HttpError(url, 0, "invalid-url", `Invalid URL: ${url}`);
    }
    const timeout = AbortSignal.timeout(o.timeoutMs ?? opts.timeoutMs ?? 15_000);
    const signal = o.signal ? AbortSignal.any([timeout, o.signal]) : timeout;
    let headers: Record<string, string> = { "user-agent": USER_AGENT, accept: "*/*", ...lowerKeys(o.headers) };
    let verb: string = method;
    let body = o.body;

    for (let hop = 0; ; hop++) {
      if (current.protocol !== "http:" && current.protocol !== "https:") throw new HttpError(url, 0, "invalid-url", `Unsupported protocol: ${current.protocol}`);
      try {
        await assertPublicHost(current, network);
      } catch (err) {
        if (err instanceof BlockedAddressError) throw new HttpError(url, 0, "blocked", `Refused ${current.host}: ${err.message}`);
        throw new HttpError(url, 0, "network", `Fetch failed for ${url}: ${err instanceof Error ? err.message : String(err)}`);
      }
      let res: Response;
      try {
        res = await fetchFn(current.toString(), { method: verb, redirect: "manual", signal, headers, ...(body !== undefined ? { body } : {}) });
      } catch (err) {
        const blocked = err instanceof BlockedAddressError ? err : err instanceof Error && err.cause instanceof BlockedAddressError ? err.cause : undefined;
        if (blocked) throw new HttpError(url, 0, "blocked", `Refused ${current.host}: ${blocked.message}`);
        throw new HttpError(url, 0, "network", `Fetch failed for ${url}: ${err instanceof Error ? err.message : String(err)}`);
      }

      if (REDIRECTS.has(res.status)) {
        const location = res.headers.get("location");
        await res.body?.cancel().catch(() => undefined);
        if (!location) throw new HttpError(url, res.status, "status");
        if (hop >= MAX_REDIRECTS) throw new HttpError(url, res.status, "redirect", `Too many redirects for ${url}`);
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new HttpError(url, res.status, "redirect", `Invalid redirect from ${url}`);
        }
        if (next.origin !== current.origin) {
          const { authorization: _a, cookie: _c, ...rest } = headers;
          headers = rest;
        }
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && verb === "POST")) {
          verb = "GET";
          body = undefined;
          const { "content-type": _ct, ...rest } = headers;
          headers = rest;
        }
        current = next;
        continue;
      }

      if (res.status < 200 || res.status >= 300) {
        await res.body?.cancel().catch(() => undefined);
        throw new HttpError(url, res.status, "status");
      }
      const contentType = res.headers.get("content-type") ?? "";
      let bytes: Uint8Array;
      let truncated: boolean;
      try {
        ({ bytes, truncated } = await readCapped(res, o.maxBytes ?? opts.maxBytes ?? 2_000_000));
      } catch (err) {
        throw new HttpError(url, res.status, "network", `Reading ${url} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return { status: res.status, url: current.toString(), contentType, text: decodeBody(bytes, contentType), truncated };
    }
  };

  const parseJson = <T>(url: string, r: HttpResult): T => {
    if (r.truncated) throw new HttpError(url, r.status, "too-large", `Response too large for ${url}`);
    try {
      return JSON.parse(r.text) as T;
    } catch {
      throw new HttpError(url, r.status, "invalid-json", `Invalid JSON from ${url}`);
    }
  };

  return {
    getText: (url, o = {}) => request("GET", url, o),
    async getJson<T>(url: string, o: HttpOptions = {}): Promise<T> {
      return parseJson<T>(url, await request("GET", url, { ...o, headers: { accept: "application/json", ...o.headers } }));
    },
    async postForm<T>(url: string, form: Record<string, string>, o: HttpOptions = {}): Promise<T> {
      const body = new URLSearchParams(form).toString();
      return parseJson<T>(url, await request("POST", url, { ...o, body, headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", ...o.headers } }));
    },
  };
}

async function readCapped(res: Response, maxBytes: number): Promise<{ bytes: Uint8Array; truncated: boolean }> {
  if (!res.body) return { bytes: new Uint8Array(await res.arrayBuffer()), truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  return { bytes: Buffer.concat(chunks), truncated };
}
