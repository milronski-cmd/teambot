import { promises as dns } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { ServiceError } from "@teambot/contracts";
import type { FetchLike, FetchResponseLike } from "./types.ts";

export const MAX_BODY_BYTES = 2 * 1024 * 1024;

/**
 * Security invariant (SSRF): routines may only watch the public internet. Loopback, private, link-local, CGNAT,
 * ULA, multicast, documentation and reserved ranges are refused, so an agent-made routine cannot read the TeamBot
 * API, a router page or anything else on the user's network.
 */
const blocked = new BlockList();
const V4: [string, number][] = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
];
const V6: [string, number][] = [
  ["::", 128], ["::1", 128], ["64:ff9b:1::", 48], ["100::", 64], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10],
  ["fec0::", 10], ["ff00::", 8],
];
for (const [net, prefix] of V4) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of V6) blocked.addSubnet(net, prefix, "ipv6");

function hextets(ip: string): number[] | undefined {
  let s = ip.toLowerCase();
  const dotted = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(1).map(Number) as [number, number, number, number];
    s = `${s.slice(0, dotted.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const parts = [...head, ...Array<string>(Math.max(0, fill)).fill("0"), ...tail];
  if (parts.length !== 8) return undefined;
  const out = parts.map((x) => parseInt(x, 16));
  return out.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? out : undefined;
}

const v4of = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;

/** True for any address a watcher must not connect to (and for anything that is not an IP address). */
export function isBlockedAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const family = isIP(ip);
  if (family === 4) return blocked.check(ip, "ipv4");
  if (family !== 6) return true;
  if (blocked.check(ip, "ipv6")) return true;
  const h = hextets(ip);
  if (!h) return true;
  const zero = (from: number, to: number) => h.slice(from, to).every((x) => x === 0);
  // IPv4 embedded in IPv6: compatible (::/96), mapped (::ffff:0:0/96), NAT64 (64:ff9b::/96), 6to4 (2002::/16).
  if (zero(0, 6) || (zero(0, 5) && h[5] === 0xffff) || (h[0] === 0x64 && h[1] === 0xff9b && zero(2, 6))) {
    return blocked.check(v4of(h[6]!, h[7]!), "ipv4");
  }
  if (h[0] === 0x2002) return blocked.check(v4of(h[1]!, h[2]!), "ipv4");
  // Teredo tunnels (2001::/32) can reach anything behind them.
  return h[0] === 0x2001 && h[1] === 0;
}

/** Host names that resolve inside the local network by convention (no DNS lookup needed to refuse them). */
function isLocalName(host: string): boolean {
  const n = host.toLowerCase().replace(/\.$/, "");
  return (
    !n.includes(".") ||
    n === "localhost" ||
    [".localhost", ".local", ".lan", ".home", ".internal", ".intranet", ".corp", ".home.arpa"].some((s) => n.endsWith(s))
  );
}

/** Synchronous check at save and before every poll: http(s) only, no literal private address, no local name. */
export function assertWatchableUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ServiceError("invalid-url", 400, `not a valid url: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new ServiceError("invalid-url", 400, `only http(s) urls can be watched: ${raw}`);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) ? isBlockedAddress(host) : isLocalName(host)) {
    throw new ServiceError("private-url", 400, `addresses on the local or private network cannot be watched: ${url.host}`);
  }
  return url;
}

export type Resolver = (hostname: string) => Promise<{ address: string; family: number }[]>;

const systemResolver: Resolver = (hostname) => dns.lookup(hostname, { all: true, verbatim: true });

export interface SafeFetchOptions {
  /** Name resolution; default the system resolver. Tests inject a fake so no DNS query leaves the machine. */
  resolve?: Resolver;
  /** Default isBlockedAddress. */
  isBlocked?: (address: string) => boolean;
  maxRedirects?: number;
  maxBytes?: number;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * fetch for watchers. Every connection (also after a redirect) is checked against the resolved addresses, so a
 * DNS name that points at the local network, a redirect to one, or a rebinding between check and connect cannot
 * get through. The body is a stream; text() reads at most maxBytes (2 MB) and drops the connection after that.
 */
export function createSafeFetch(opts: SafeFetchOptions = {}): FetchLike {
  const resolve = opts.resolve ?? systemResolver;
  const isBlocked = opts.isBlocked ?? isBlockedAddress;
  const maxRedirects = opts.maxRedirects ?? 5;
  const maxBytes = opts.maxBytes ?? MAX_BODY_BYTES;

  const pick = (hostname: string, all: { address: string; family: number }[], wanted: unknown) => {
    if (all.some((a) => isBlocked(a.address))) throw new ServiceError("private-url", 400, `${hostname} resolves to a local or private address`);
    const family = wanted === 4 || wanted === "IPv4" ? 4 : wanted === 6 || wanted === "IPv6" ? 6 : 0;
    const usable = (family ? all.filter((a) => a.family === family) : all).map((a) => ({ address: a.address, family: a.family }));
    if (!usable.length) throw Object.assign(new Error(`cannot resolve ${hostname}`), { code: "ENOTFOUND" });
    return usable;
  };

  const lookup: LookupFunction = (hostname, options, callback) => {
    void resolve(hostname).then(
      (all) => {
        let usable: { address: string; family: number }[];
        try {
          usable = pick(hostname, all, options.family);
        } catch (err) {
          callback(err as NodeJS.ErrnoException, "", 0);
          return;
        }
        if (options.all) callback(null, usable);
        else callback(null, usable[0]!.address, usable[0]!.family);
      },
      (err: unknown) => callback(err as NodeJS.ErrnoException, "", 0),
    );
  };

  const open = (url: URL, init: { signal?: AbortSignal; headers?: Record<string, string> }) =>
    new Promise<IncomingMessage>((resolveRes, reject) => {
      const host = url.hostname.replace(/^\[|\]$/g, "");
      if (isIP(host) && isBlocked(host)) return reject(new ServiceError("private-url", 400, `addresses on the local or private network cannot be watched: ${url.host}`));
      const send = url.protocol === "https:" ? httpsRequest : httpRequest;
      const req = send(url, { method: "GET", headers: init.headers ?? {}, lookup, ...(init.signal ? { signal: init.signal } : {}) }, resolveRes);
      req.on("error", reject);
      req.end();
    });

  return async (raw, init = {}) => {
    let url = new URL(raw);
    for (let hop = 0; ; hop++) {
      if (url.protocol !== "http:" && url.protocol !== "https:") throw new ServiceError("invalid-url", 400, `only http(s) urls can be watched: ${url.href}`);
      const res = await open(url, init);
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (REDIRECTS.has(status) && location) {
        res.destroy();
        if (hop >= maxRedirects) throw new Error(`too many redirects for ${raw}`);
        url = new URL(location, url);
        continue;
      }
      const header = (name: string): string | null => {
        const v = res.headers[name.toLowerCase()];
        return v === undefined ? null : Array.isArray(v) ? v.join(", ") : String(v);
      };
      const out: FetchResponseLike = {
        ok: status >= 200 && status < 300,
        status,
        headers: { get: header },
        body: res,
        text: () => readCapped(res, maxBytes, charsetOf(header("content-type"))),
      };
      return out;
    }
  };
}

export function charsetOf(contentType: string | null | undefined): string | undefined {
  return contentType ? /charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1] : undefined;
}

function decoder(charset: string | undefined): TextDecoder {
  try {
    return new TextDecoder(charset ?? "utf-8");
  } catch {
    return new TextDecoder("utf-8");
  }
}

async function* chunksOf(body: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>): AsyncGenerator<Uint8Array> {
  if (Symbol.asyncIterator in body) {
    yield* body as AsyncIterable<Uint8Array>;
    return;
  }
  const reader = (body as ReadableStream<Uint8Array>).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/** Reads a body up to maxBytes and stops there (the rest is never downloaded); decodes with the given charset. */
export async function readCapped(
  body: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
  maxBytes: number,
  charset?: string,
): Promise<string> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of chunksOf(body)) {
    const room = maxBytes - size;
    if (chunk.byteLength >= room) {
      parts.push(chunk.subarray(0, room));
      size += room;
      break;
    }
    parts.push(chunk);
    size += chunk.byteLength;
  }
  return decoder(charset).decode(Buffer.concat(parts));
}

/** Releases an unread body (error responses), so the connection does not linger. */
export async function discardBody(body: FetchResponseLike["body"]): Promise<void> {
  if (!body) return;
  try {
    if (Symbol.asyncIterator in body) await (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]().return?.();
    else await (body as ReadableStream<Uint8Array>).cancel();
  } catch {
    // already closed
  }
}
