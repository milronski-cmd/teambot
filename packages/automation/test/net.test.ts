import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { assertWatchableUrl, createSafeFetch, isBlockedAddress, type FetchLike, type Resolver } from "../src/index.ts";
import { fetchText } from "../src/watchers.ts";
import { makeEnv, routine } from "./helpers.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

/** A loopback test server; the tests reach it through a fake resolver, never through real DNS. */
async function serve(handler: Parameters<typeof createServer>[1]): Promise<number> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return (server.address() as AddressInfo).port;
}

const fakeDns =
  (table: Record<string, string>): Resolver =>
  async (host) => {
    const address = table[host];
    if (!address) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: "ENOTFOUND" });
    return [{ address, family: address.includes(":") ? 6 : 4 }];
  };

/** The loopback test server counts as "public"; every other private address stays blocked. */
const onlyTestServerAllowed = (ip: string) => ip !== "127.0.0.1" && isBlockedAddress(ip);

describe("SSRF guard", () => {
  it("classifies private, local and special addresses", () => {
    for (const ip of [
      "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0",
      "224.0.0.1", "255.255.255.255", "198.18.0.1", "::1", "::", "fe80::1", "fd12:3456::1", "fc00::1", "ff02::1",
      "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:a00:1::1", "2001:0:1::1", "[::1]",
      "fe80::1%eth0", "not-an-ip",
    ]) {
      expect(isBlockedAddress(ip), ip).toBe(true);
    }
    for (const ip of ["8.8.8.8", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8", "64:ff9b::808:808", "2002:808:808::1"]) {
      expect(isBlockedAddress(ip), ip).toBe(false);
    }
  });

  it("refuses local and private urls when a routine is saved", () => {
    const { scheduler } = makeEnv();
    for (const url of [
      "http://127.0.0.1:8790/api/v1/agents", "http://localhost:4747/", "http://[::1]/", "http://10.0.0.5/feed", "http://router/",
      "http://nas.local/", "http://0x7f.1/", "http://2130706433/", "http://169.254.169.254/latest/meta-data/", "ftp://example.com/",
    ]) {
      expect(() => scheduler.upsertRoutine(routine({ trigger: { kind: "feed", url } })), url).toThrow(expect.objectContaining({ status: 400 }));
    }
    expect(scheduler.upsertRoutine(routine({ id: "rtn_ok", trigger: { kind: "page-change", url: "https://shop.example/product" } })).id).toBe("rtn_ok");
    expect(assertWatchableUrl("https://blog.example/feed").host).toBe("blog.example");
  });

  it("refuses a name that resolves to a private address before connecting", async () => {
    const safe = createSafeFetch({ resolve: fakeDns({ "evil.example": "192.168.1.1" }) });
    await expect(safe("http://evil.example/")).rejects.toMatchObject({ code: "private-url" });
    const mixed = createSafeFetch({ resolve: async () => [{ address: "93.184.216.34", family: 4 }, { address: "127.0.0.1", family: 4 }] });
    await expect(mixed("http://mixed.example/")).rejects.toMatchObject({ code: "private-url" });
  });

  it("checks every redirect hop, also when the target is a literal address", async () => {
    const port = await serve((req, res) => {
      if (req.url === "/to-name") res.writeHead(302, { location: `http://internal.example:${port}/secret` }).end();
      else if (req.url === "/to-ip") res.writeHead(301, { location: "http://169.254.169.254/latest/meta-data/" }).end();
      else if (req.url === "/hop") res.writeHead(307, { location: "/final" }).end();
      else res.writeHead(200, { "content-type": "text/plain" }).end("public page");
    });
    const safe = createSafeFetch({ resolve: fakeDns({ "public.example": "127.0.0.1", "internal.example": "10.0.0.7" }), isBlocked: onlyTestServerAllowed });
    await expect(safe(`http://public.example:${port}/to-name`)).rejects.toMatchObject({ code: "private-url" });
    await expect(safe(`http://public.example:${port}/to-ip`)).rejects.toMatchObject({ code: "private-url" });
    const ok = await safe(`http://public.example:${port}/hop`);
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("public page");
  });

  it("the default guard refuses the loopback test server itself", async () => {
    const port = await serve((_req, res) => res.end("should not be read"));
    const safe = createSafeFetch({ resolve: fakeDns({ "public.example": "127.0.0.1" }) });
    await expect(safe(`http://public.example:${port}/`)).rejects.toMatchObject({ code: "private-url" });
  });
});

describe("bounded reads", () => {
  it("stops reading an endless body at 2 MB and drops the connection", async () => {
    let closed = false;
    const port = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      const chunk = Buffer.alloc(64 * 1024, "a");
      const pump = () => {
        while (!closed && res.write(chunk));
        if (!closed) res.once("drain", pump);
      };
      res.on("close", () => (closed = true));
      pump();
    });
    const safe = createSafeFetch({ resolve: fakeDns({ "big.example": "127.0.0.1" }), isBlocked: onlyTestServerAllowed });
    const text = await fetchText(safe, `http://big.example:${port}/`);
    expect(text.length).toBe(2 * 1024 * 1024);
    await new Promise((r) => setTimeout(r, 100));
    expect(closed).toBe(true);
  });

  it("decodes with the charset from the Content-Type header", async () => {
    const port = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=windows-1252" });
      res.end(Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    });
    const safe = createSafeFetch({ resolve: fakeDns({ "cafe.example": "127.0.0.1" }), isBlocked: onlyTestServerAllowed });
    expect(await fetchText(safe, `http://cafe.example:${port}/`)).toBe("café");
  });

  it("reads a web stream body with the same cap and never calls text()", async () => {
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024 * 1024).fill(98));
      },
    });
    const fetch: FetchLike = async () => ({
      ok: true,
      status: 200,
      body,
      text: async () => {
        throw new Error("text() must not be called for a streamed body");
      },
    });
    const text = await fetchText(fetch, "https://stream.example/");
    expect(text.length).toBe(2 * 1024 * 1024);
    expect(pulled).toBeLessThan(6);
  });

  it("refuses a private url at poll time even with an injected fetch", async () => {
    const calls: string[] = [];
    const fetch: FetchLike = async (url) => (calls.push(url), { ok: true, status: 200, text: async () => "" });
    await expect(fetchText(fetch, "http://127.0.0.1:8790/api/v1/agents")).rejects.toMatchObject({ code: "private-url" });
    expect(calls).toEqual([]);
  });
});
