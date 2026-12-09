import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import zlib from "node:zlib";

export interface ResolvedAddress {
  address: string;
  family: number;
}

/** Resolves a host name to every address it has. */
export type LookupFn = (hostname: string) => Promise<ResolvedAddress[]>;

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * Where watchers and forwarded links may connect. Security invariant: web content, feeds and forwarded links are
 * untrusted, so by default nothing on this PC or the local network is reachable (the local model endpoint, the
 * TeamBot API, a router admin page). `allowPrivateHosts` opts single intranet hosts back in.
 */
export interface NetworkPolicy {
  lookup?: LookupFn;
  /** Host names (and their subdomains) that may resolve to private addresses. */
  allowPrivateHosts?: string[];
}

export const systemLookup: LookupFn = (hostname) =>
  new Promise((resolve, reject) => {
    dnsLookup(hostname, { all: true, verbatim: true }, (err, addresses: LookupAddress[]) => (err ? reject(err) : resolve(addresses)));
  });

const nonPublic = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  nonPublic.addSubnet(net, bits, "ipv4");
}
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  nonPublic.addSubnet(net, bits, "ipv6");
}

/** IPv4 address embedded in a NAT64 (64:ff9b::/96) address. */
function nat64Embedded(address: string): string | undefined {
  let host: string;
  try {
    host = new URL(`http://[${address}]/`).hostname.slice(1, -1);
  } catch {
    return undefined;
  }
  const m = /^64:ff9b::(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4})$/i.exec(host);
  if (!m?.[2]) return undefined;
  const n = ((Number.parseInt(m[1] ?? "0", 16) << 16) >>> 0) + Number.parseInt(m[2], 16);
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
}

/**
 * Loopback, private (RFC 1918 and carrier-grade NAT), link-local, unique-local (ULA), unspecified, multicast and
 * reserved addresses, also when written as IPv4-mapped or NAT64 IPv6. Anything that is not an IP address counts as
 * non-public.
 */
export function isNonPublicAddress(address: string): boolean {
  if (address.includes("%")) return true;
  const family = isIP(address);
  if (family === 4) return nonPublic.check(address, "ipv4");
  if (family === 6) {
    if (nonPublic.check(address, "ipv6")) return true;
    const v4 = nat64Embedded(address);
    return v4 !== undefined && nonPublic.check(v4, "ipv4");
  }
  return true;
}

export class BlockedAddressError extends Error {
  readonly host: string;
  readonly address: string;
  constructor(host: string, address: string) {
    super(host === address ? `${host} is not a public address` : `${host} resolves to ${address}, which is not a public address`);
    this.name = "BlockedAddressError";
    this.host = host;
    this.address = address;
  }
}

const bareHost = (hostname: string) => hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();

function privateAllowed(host: string, policy: NetworkPolicy): boolean {
  return (policy.allowPrivateHosts ?? []).some((h) => {
    const allowed = bareHost(h.trim());
    return allowed !== "" && (host === allowed || host.endsWith(`.${allowed}`));
  });
}

async function checkedAddresses(hostname: string, policy: NetworkPolicy): Promise<ResolvedAddress[]> {
  const host = bareHost(hostname);
  const family = isIP(host);
  const loopbackName = host === "localhost" || host.endsWith(".localhost");
  const addresses = family ? [{ address: host, family }] : loopbackName ? [{ address: "127.0.0.1", family: 4 }] : await (policy.lookup ?? systemLookup)(host);
  if (addresses.length === 0) throw new Error(`No address found for ${host}`);
  if (!privateAllowed(host, policy)) {
    const bad = addresses.find((a) => isNonPublicAddress(a.address));
    if (bad) throw new BlockedAddressError(host, bad.address);
  }
  return addresses;
}

/** Throws BlockedAddressError when the URL's host is, or resolves to, a non-public address that is not allowed. */
export async function assertPublicHost(url: URL, policy: NetworkPolicy): Promise<void> {
  await checkedAddresses(url.hostname, policy);
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * GET/POST over node:http(s) where the address check runs inside the socket's own DNS lookup, so a host that
 * resolves to a public address for the pre-check and to 127.0.0.1 a moment later (DNS rebinding) is still refused.
 * Redirects are not followed here (the HTTP client follows them and checks every hop).
 */
export function createGuardedFetch(policy: NetworkPolicy = {}): FetchFn {
  const lookup = (hostname: string, options: { family?: number | string; all?: boolean }, callback: LookupCallback): void => {
    checkedAddresses(hostname, policy).then(
      (addresses) => {
        const wanted = options.family === 4 || options.family === 6 ? addresses.filter((a) => a.family === options.family) : addresses;
        const first = wanted[0];
        if (!first) {
          callback(Object.assign(new Error(`No IPv${String(options.family)} address for ${hostname}`), { code: "ENOTFOUND" }), "");
          return;
        }
        if (options.all) callback(null, wanted.map((a) => ({ address: a.address, family: a.family })));
        else callback(null, first.address, first.family);
      },
      (err: Error) => callback(err, ""),
    );
  };

  return (input, init = {}) =>
    new Promise<Response>((resolve, reject) => {
      const url = new URL(input);
      const mod = url.protocol === "https:" ? https : url.protocol === "http:" ? http : undefined;
      if (!mod) {
        reject(new TypeError(`Unsupported protocol: ${url.protocol}`));
        return;
      }
      const headers = new Headers(init.headers);
      if (!headers.has("accept-encoding")) headers.set("accept-encoding", "gzip, deflate, br");
      const method = (init.method ?? "GET").toUpperCase();
      const req = mod.request(url, {
        method,
        headers: Object.fromEntries(headers),
        lookup: lookup as never,
        agent: false,
        ...(init.signal ? { signal: init.signal } : {}),
      });
      req.on("error", reject);
      req.on("response", (res) => {
        const status = res.statusCode ?? 0;
        const out = new Headers();
        for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
          try {
            out.append(res.rawHeaders[i]!, res.rawHeaders[i + 1]!);
          } catch {
            // A header value fetch would reject (e.g. raw non-ASCII) is not needed by any caller.
          }
        }
        const encoding = String(res.headers["content-encoding"] ?? "").trim().toLowerCase();
        const decoder =
          encoding === "gzip" || encoding === "x-gzip"
            ? zlib.createGunzip()
            : encoding === "deflate"
              ? zlib.createInflate()
              : encoding === "br"
                ? zlib.createBrotliDecompress()
                : undefined;
        let body: Readable = res;
        if (decoder) {
          res.on("error", (err) => decoder.destroy(err));
          body = res.pipe(decoder);
          out.delete("content-encoding");
          out.delete("content-length");
        }
        const noBody = status === 204 || status === 205 || status === 304 || method === "HEAD";
        if (noBody) res.resume();
        try {
          resolve(new Response(noBody ? null : (Readable.toWeb(body) as ReadableStream<Uint8Array>), { status, statusText: res.statusMessage ?? "", headers: out }));
        } catch (err) {
          res.destroy();
          reject(err);
        }
      });
      if (typeof init.body === "string") req.write(init.body);
      req.end();
    });
}
