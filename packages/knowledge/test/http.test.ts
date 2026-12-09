import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeBody, documentCharset, headerCharset } from "../src/charset.ts";
import { createHttpClient, HttpError } from "../src/http.ts";
import { createGuardedFetch, isNonPublicAddress } from "../src/net.ts";
import { parseFeed } from "../src/feed.ts";
import { fakeFetch, fakeLookup, setup, watcher } from "./helpers.ts";

const latin1Feed = (encodingDecl: string) =>
  Buffer.concat([
    Buffer.from(`<?xml version="1.0"${encodingDecl}?><rss><channel><title>Caf`, "latin1"),
    Buffer.from([0xe9]),
    Buffer.from(" news</title><item><title>Prijs ", "latin1"),
    Buffer.from([0x80]),
    Buffer.from(" 5 voor ", "latin1"),
    Buffer.from([0xe9, 0xe9, 0x6e]),
    Buffer.from(" klant</title><link>https://cafe.example/1</link></item></channel></rss>", "latin1"),
  ]);

describe("address policy", () => {
  it("treats loopback, private, link-local, ULA, CGNAT, unspecified, multicast and mapped forms as non-public", () => {
    for (const a of ["127.0.0.1", "127.8.9.10", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.10", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fd12:3456::1", "fc00::1", "fe80::1", "fe80::1%12", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.0.0.1", "64:ff9b::7f00:1", "localhost", ""]) {
      expect(isNonPublicAddress(a), a).toBe(true);
    }
    for (const a of ["93.184.215.14", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2a00:1450:4001:81a::200e", "64:ff9b::808:808"]) {
      expect(isNonPublicAddress(a), a).toBe(false);
    }
  });

  it("refuses IP literals and host names that resolve to this machine or the LAN, before any request", async () => {
    const ff = fakeFetch({});
    const http = createHttpClient({ fetch: ff.fn, network: { lookup: fakeLookup({ "router.lan": "192.168.1.1", "rebind.example": "127.0.0.1", "v6.example": "fd00::5" }) } });
    for (const url of ["http://127.0.0.1:4848/api/v1/agents", "http://[::1]/", "http://2130706433/", "http://0x7f.1/", "http://169.254.169.254/latest/meta-data/", "http://[::ffff:127.0.0.1]/", "http://router.lan/admin", "http://localhost:4848/", "http://api.localhost./", "https://rebind.example/x", "https://v6.example/"]) {
      await expect(http.getText(url), url).rejects.toMatchObject({ reason: "blocked", status: 0 });
    }
    expect(ff.calls).toHaveLength(0);
  });

  it("lets the person allow single intranet hosts", async () => {
    const ff = fakeFetch({ "http://wiki.corp.example/page": { body: "intranet" } });
    const http = createHttpClient({ fetch: ff.fn, network: { lookup: fakeLookup({ "wiki.corp.example": "10.0.0.8" }), allowPrivateHosts: ["corp.example"] } });
    expect((await http.getText("http://wiki.corp.example/page")).text).toBe("intranet");
  });

  it("checks every redirect hop, drops credentials when a redirect leaves the origin, and limits redirects", async () => {
    const ff = fakeFetch({
      "https://a.example/start": { status: 302, body: "", headers: { location: "https://b.example/next" } },
      "https://b.example/next": { status: 301, body: "", headers: { location: "/final" } },
      "https://b.example/final": { body: "done" },
      "https://a.example/evil": { status: 302, body: "", headers: { location: "http://127.0.0.1:4848/api/v1/settings" } },
      "https://a.example/loop": { status: 302, body: "", headers: { location: "https://a.example/loop" } },
    });
    const http = createHttpClient({ fetch: ff.fn, network: { lookup: fakeLookup() } });
    const r = await http.getText("https://a.example/start", { headers: { authorization: "Bearer secret" } });
    expect(r).toMatchObject({ text: "done", url: "https://b.example/final" });
    expect(ff.calls.map((c) => [c.url, c.headers.authorization])).toEqual([
      ["https://a.example/start", "Bearer secret"],
      ["https://b.example/next", undefined],
      ["https://b.example/final", undefined],
    ]);
    await expect(http.getText("https://a.example/evil")).rejects.toMatchObject({ reason: "blocked" });
    expect(ff.calls.some((c) => c.url.includes("127.0.0.1"))).toBe(false);
    await expect(http.getText("https://a.example/loop")).rejects.toMatchObject({ reason: "redirect" });
  });

  it("a forwarded link to the local network is answered honestly without fetching it", async () => {
    const { svc, http, model } = setup({ agents: undefined });
    const res = await svc.evaluateForwarded("http://localhost:4848/api/v1/settings", "agt_x");
    expect(res.verdict).toBe("unsure");
    expect(res.reasoning).toContain("local network");
    expect(http.calls).toHaveLength(0);
    expect(model.calls).toHaveLength(0);
  });

  it("watchers pointing at the local network fail without a request", async () => {
    const { svc, http } = setup({ lookup: fakeLookup({ "nas.local": "192.168.0.20" }) });
    svc.upsertWatcher(watcher({ id: "w_nas", kind: "rss", target: "http://nas.local/feed.xml" }));
    await expect(svc.runWatcher("w_nas")).rejects.toBeInstanceOf(HttpError);
    expect(http.calls).toHaveLength(0);
  });
});

describe("guarded transport (node:http with the check inside the socket's DNS lookup)", () => {
  let server: Server;
  let port: number;
  let hits = 0;
  beforeAll(async () => {
    server = createServer((req, res) => {
      hits++;
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "/latin1" });
        res.end();
        return;
      }
      if (req.url === "/form" && req.method === "POST") {
        let body = "";
        req.on("data", (c: Buffer) => (body += c.toString()));
        req.on("end", () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ got: body, type: req.headers["content-type"] }));
        });
        return;
      }
      res.writeHead(200, { "content-type": "application/rss+xml; charset=windows-1252", "content-encoding": "gzip" });
      res.end(gzipSync(latin1Feed("")));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it("refuses a host that resolves to a public address for the check and to 127.0.0.1 when connecting (DNS rebinding)", async () => {
    let n = 0;
    const lookup = async () => [{ address: n++ === 0 ? "93.184.215.14" : "127.0.0.1", family: 4 }];
    const before = hits;
    const http = createHttpClient({ network: { lookup } });
    await expect(http.getText(`http://rebind.test:${port}/latin1`)).rejects.toMatchObject({ reason: "blocked" });
    expect(n).toBe(2);
    expect(hits).toBe(before);
  });

  it("connects to an allowed intranet host, follows its redirect, decompresses gzip and decodes windows-1252", async () => {
    const network = { lookup: fakeLookup({ "intranet.test": "127.0.0.1" }), allowPrivateHosts: ["intranet.test"] };
    const http = createHttpClient({ fetch: createGuardedFetch(network), network });
    const r = await http.getText(`http://intranet.test:${port}/redirect`);
    expect(r.url).toBe(`http://intranet.test:${port}/latin1`);
    const feed = parseFeed(r.text);
    expect(feed.title).toBe("Café news");
    expect(feed.entries[0]!.title).toBe("Prijs € 5 voor één klant");
    const posted = await http.postForm<{ got: string; type: string }>(`http://intranet.test:${port}/form`, { grant_type: "client_credentials" });
    expect(posted).toEqual({ got: "grant_type=client_credentials", type: "application/x-www-form-urlencoded" });
  });
});

describe("charset decoding", () => {
  it("uses the Content-Type charset, then the XML declaration or meta tag, then UTF-8; a BOM wins", () => {
    expect(headerCharset('text/html; charset="ISO-8859-1"')).toBe("ISO-8859-1");
    expect(decodeBody(latin1Feed(""), "application/xml; charset=windows-1252")).toContain("Café");
    expect(documentCharset(latin1Feed(' encoding="ISO-8859-1"'))).toBe("ISO-8859-1");
    expect(decodeBody(latin1Feed(' encoding="ISO-8859-1"'), "application/xml")).toContain("Prijs € 5 voor één");
    const html = Buffer.concat([Buffer.from('<html><head><meta charset="windows-1252"><title>Caf', "latin1"), Buffer.from([0xe9]), Buffer.from("</title>", "latin1")]);
    expect(decodeBody(html, "text/html")).toContain("Café");
    const httpEquiv = Buffer.concat([Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1"><p>', "latin1"), Buffer.from([0xe9])]);
    expect(decodeBody(httpEquiv, "text/html")).toContain("<p>é");
    expect(decodeBody(Buffer.from("héllo", "utf8"), "text/plain")).toBe("héllo");
    expect(decodeBody(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("é", "utf8")]), "text/plain; charset=windows-1252")).toBe("é");
    expect(decodeBody(Buffer.from([0xff, 0xfe, 0x41, 0x00]), "")).toBe("A");
    expect(decodeBody(Buffer.from("plain", "utf8"), "text/plain; charset=no-such-charset")).toBe("plain");
  });

  it("decodes a windows-1252 feed end to end through a watcher", async () => {
    const { svc } = setup({ routes: { "https://cafe.example/feed": { body: latin1Feed(' encoding="windows-1252"'), contentType: "application/rss+xml" } } });
    svc.upsertWatcher(watcher({ id: "w_cafe", kind: "rss", target: "https://cafe.example/feed" }));
    const [item] = await svc.runWatcher("w_cafe");
    expect(item!.title).toBe("Prijs € 5 voor één klant");
  });
});
