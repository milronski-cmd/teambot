export const USER_AGENT = "TeamBot/5";

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface HttpResult {
  status: number;
  url: string;
  contentType: string;
  text: string;
  truncated: boolean;
}

export class HttpError extends Error {
  readonly status: number;
  readonly url: string;
  constructor(url: string, status: number, message?: string) {
    super(message ?? `HTTP ${status} for ${url}`);
    this.name = "HttpError";
    this.status = status;
    this.url = url;
  }
}

export interface HttpClient {
  getText(url: string, opts?: HttpOptions): Promise<HttpResult>;
  getJson<T = unknown>(url: string, opts?: HttpOptions): Promise<T>;
}

/**
 * Plain HTTP GET with a timeout, a body size cap and a neutral user agent.
 * Only http(s) URLs are fetched; responses outside 2xx throw HttpError.
 */
export function createHttpClient(fetchFn: FetchFn = globalThis.fetch, defaults: { timeoutMs?: number; maxBytes?: number } = {}): HttpClient {
  const getText = async (url: string, opts: HttpOptions = {}): Promise<HttpResult> => {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new HttpError(url, 0, `Invalid URL: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new HttpError(url, 0, `Unsupported protocol: ${parsed.protocol}`);
    const timeout = AbortSignal.timeout(opts.timeoutMs ?? defaults.timeoutMs ?? 15_000);
    const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
    let res: Response;
    try {
      res = await fetchFn(parsed.toString(), {
        method: "GET",
        redirect: "follow",
        signal,
        headers: { "user-agent": USER_AGENT, accept: "*/*", ...opts.headers },
      });
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new HttpError(url, 0, `Fetch failed for ${url}: ${reason}`);
    }
    if (res.status < 200 || res.status >= 300) {
      await res.body?.cancel().catch(() => undefined);
      throw new HttpError(url, res.status);
    }
    const maxBytes = opts.maxBytes ?? defaults.maxBytes ?? 2_000_000;
    const { text, truncated } = await readCapped(res, maxBytes);
    return { status: res.status, url: res.url || parsed.toString(), contentType: res.headers.get("content-type") ?? "", text, truncated };
  };

  return {
    getText,
    async getJson<T>(url: string, opts: HttpOptions = {}): Promise<T> {
      const r = await getText(url, { ...opts, headers: { accept: "application/json", ...opts.headers } });
      if (r.truncated) throw new HttpError(url, r.status, `Response too large for ${url}`);
      try {
        return JSON.parse(r.text) as T;
      } catch {
        throw new HttpError(url, r.status, `Invalid JSON from ${url}`);
      }
    },
  };
}

async function readCapped(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!res.body) return { text: await res.text(), truncated: false };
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
  return { text: new TextDecoder().decode(Buffer.concat(chunks)), truncated };
}
