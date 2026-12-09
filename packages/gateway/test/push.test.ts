import crypto from "node:crypto";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { Device } from "@teambot/contracts";
import { createApnsSender, createWebPushSender, decryptPayload, encryptPayload, generateVapidKeys, vapidAuthorization, type ApnsConfig, type PushMessage } from "../src/index.ts";
import { fakeVault } from "./helpers.ts";

const msg: PushMessage = { title: "Goedkeuring nodig", body: "Pagina publiceren?", tag: "apr-1", kind: "approval", approvalId: "apr_1", urgent: false };

function browserSubscription() {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  const auth = crypto.randomBytes(16).toString("base64url");
  const p256dh = ecdh.getPublicKey().toString("base64url");
  return { ecdh, auth, p256dh };
}

function verifyEs256(jwt: string, publicKey: crypto.KeyObject): Record<string, unknown> {
  const [h, p, sig] = jwt.split(".") as [string, string, string];
  const ok = crypto.verify("sha256", Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url"));
  expect(ok).toBe(true);
  return { ...JSON.parse(Buffer.from(h, "base64url").toString()), ...JSON.parse(Buffer.from(p, "base64url").toString()) };
}

describe("Web Push", () => {
  it("encrypts so only the browser can read the payload (RFC 8291)", () => {
    const b = browserSubscription();
    const cipher = encryptPayload(Buffer.from('{"title":"hoi"}'), b.p256dh, b.auth);
    expect(cipher.includes(Buffer.from("hoi"))).toBe(false);
    expect(decryptPayload(cipher, b.ecdh.getPrivateKey(), b.p256dh, b.auth).toString()).toBe('{"title":"hoi"}');
  });

  it("signs a VAPID JWT for the push service origin (RFC 8292)", () => {
    const keys = generateVapidKeys();
    const header = vapidAuthorization("https://fcm.googleapis.com/fcm/send/x", keys, "mailto:owner@example.com", 3600, 1_800_000_000);
    const [, token, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header)!;
    expect(k).toBe(keys.publicKey);
    const pub = Buffer.from(keys.publicKey, "base64url");
    const key = crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: pub.subarray(1, 33).toString("base64url"), y: pub.subarray(33).toString("base64url") }, format: "jwk" });
    expect(verifyEs256(token!, key)).toMatchObject({ alg: "ES256", aud: "https://fcm.googleapis.com", sub: "mailto:owner@example.com", exp: 1_800_003_600 });
  });

  it("creates VAPID keys once in the vault and sends an encrypted push", async () => {
    const vault = fakeVault();
    const b = browserSubscription();
    const requests: { url: string; headers: Record<string, string>; body: Buffer }[] = [];
    const sender = createWebPushSender({
      vault,
      config: { subject: "mailto:owner@example.com" },
      fetch: (async (url: string, init: RequestInit) => {
        requests.push({ url, headers: init.headers as Record<string, string>, body: Buffer.from(init.body as Uint8Array) });
        return new Response(null, { status: requests.length === 1 ? 201 : 410 });
      }) as typeof fetch,
    });
    const device: Device = { id: "dev_pwa", name: "PWA", platform: "web", pairedAt: "", revoked: false, pushToken: JSON.stringify({ endpoint: "https://web.push.apple.com/abc", keys: { p256dh: b.p256dh, auth: b.auth } }) };
    expect(sender.accepts(device)).toBe(true);
    expect(await sender.send(device, msg)).toEqual({ ok: true });
    const pub = await sender.publicKey();
    expect(vault.secrets.get("gateway-webpush-vapid")?.publicKey).toBe(pub);
    expect(requests[0]!.headers["content-encoding"]).toBe("aes128gcm");
    expect(requests[0]!.headers.urgency).toBe("high");
    const plain = JSON.parse(decryptPayload(requests[0]!.body, b.ecdh.getPrivateKey(), b.p256dh, b.auth).toString());
    expect(plain).toMatchObject({ title: "Goedkeuring nodig", approvalId: "apr_1" });
    expect(await sender.send(device, msg)).toMatchObject({ ok: false, gone: true });
  });

  it("shortens a long body to fit one record and creates one key pair for concurrent first pushes", async () => {
    const vault = fakeVault();
    const b = browserSubscription();
    const bodies: Buffer[] = [];
    const auths: string[] = [];
    const sender = createWebPushSender({
      vault,
      config: { subject: "mailto:owner@example.com" },
      fetch: (async (_url: string, init: RequestInit) => {
        bodies.push(Buffer.from(init.body as Uint8Array));
        auths.push((init.headers as Record<string, string>).authorization!);
        return new Response(null, { status: 201 });
      }) as typeof fetch,
    });
    const device: Device = { id: "dev_pwa", name: "PWA", platform: "web", pairedAt: "", revoked: false, pushToken: JSON.stringify({ endpoint: "https://web.push.apple.com/abc", keys: { p256dh: b.p256dh, auth: b.auth } }) };
    const long = { ...msg, body: "€".repeat(3000) };
    expect(await Promise.all([sender.send(device, long), sender.send(device, msg)])).toEqual([{ ok: true }, { ok: true }]);
    const plain = JSON.parse(decryptPayload(bodies[0]!, b.ecdh.getPrivateKey(), b.p256dh, b.auth).toString()) as { body: string };
    expect(plain.body.endsWith("…")).toBe(true);
    const keys = auths.map((a) => /k=(.+)$/.exec(a)![1]);
    expect(keys[0]).toBe(keys[1]);
    expect(vault.secrets.get("gateway-webpush-vapid")?.publicKey).toBe(keys[0]);
  });

  it("refuses subscriptions on unknown hosts (SSRF guard)", () => {
    const b = browserSubscription();
    const sender = createWebPushSender({ vault: fakeVault(), config: { subject: "mailto:x@example.com" } });
    const evil: Device = { id: "d", name: "x", platform: "web", pairedAt: "", revoked: false, pushToken: JSON.stringify({ endpoint: "https://127.0.0.1/push", keys: { p256dh: b.p256dh, auth: b.auth } }) };
    expect(sender.accepts(evil)).toBe(false);
  });
});

describe("APNs", () => {
  let server: http2.Http2Server | undefined;
  afterEach(() => new Promise<void>((r) => (server ? server.close(() => r()) : r())));

  const { privateKey, publicKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const p8 = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const device: Device = { id: "dev_ios", name: "iPhone", platform: "ios", pairedAt: "", revoked: false, pushToken: "ab".repeat(32) };

  async function fakeApns(respond: (n: number) => { status: number; reason?: string }) {
    const seen: { headers: http2.IncomingHttpHeaders; body: string }[] = [];
    server = http2.createServer();
    server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
      let body = "";
      stream.setEncoding("utf8");
      stream.on("data", (c: string) => (body += c));
      stream.on("end", () => {
        seen.push({ headers, body });
        const r = respond(seen.length);
        stream.respond({ ":status": r.status, "content-type": "application/json" });
        stream.end(r.reason ? JSON.stringify({ reason: r.reason }) : "");
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    return { seen, origin: `http://127.0.0.1:${(server!.address() as AddressInfo).port}` };
  }

  it("sends an alert with a valid ES256 provider token from the vault key", async () => {
    const apple = await fakeApns(() => ({ status: 200 }));
    const sender = createApnsSender({
      vault: fakeVault({ apns: { key: p8, keyId: "ABC123DEFG", teamId: "TEAM123456" } }),
      config: { loginId: "apns", topic: "app.teambot.companion", origin: apple.origin },
    });
    expect(sender.accepts(device)).toBe(true);
    expect(await sender.send(device, msg)).toEqual({ ok: true });
    sender.close();
    const req = apple.seen[0]!;
    expect(req.headers[":path"]).toBe(`/3/device/${"ab".repeat(32)}`);
    expect(req.headers["apns-topic"]).toBe("app.teambot.companion");
    expect(req.headers["apns-push-type"]).toBe("alert");
    expect(req.headers["apns-priority"]).toBe("10");
    expect(req.headers["apns-collapse-id"]).toBe("apr-1");
    const jwt = String(req.headers.authorization).replace(/^bearer /, "");
    expect(verifyEs256(jwt, publicKey)).toMatchObject({ alg: "ES256", kid: "ABC123DEFG", iss: "TEAM123456" });
    // What the iPhone app routes on (AppRoute.from(userInfo:)): approvalId, link, kind. No category: no actions.
    expect(JSON.parse(req.body)).toEqual({
      aps: { alert: { title: "Goedkeuring nodig", body: "Pagina publiceren?" }, sound: "default", "thread-id": "apr-1", "interruption-level": "active" },
      kind: "approval",
      approvalId: "apr_1",
    });
  });

  it("reads the ids and the vault key on every send, so a change in Settings applies without a restart", async () => {
    const apple = await fakeApns(() => ({ status: 200 }));
    const vault = fakeVault();
    let config: ApnsConfig | undefined;
    const sender = createApnsSender({ vault, config: () => config });
    expect(await sender.send(device, msg)).toEqual({ ok: false, gone: false, error: "APNs not configured" });
    config = { loginId: "push-apns", keyId: "ABC123DEFG", teamId: "TEAM123456", topic: "app.teambot.companion", origin: apple.origin };
    expect(await sender.configured()).toBe(false);
    vault.secrets.set("push-apns", { key: p8 });
    expect(await sender.send(device, msg)).toEqual({ ok: true });
    expect(await sender.send(device, msg)).toEqual({ ok: true });
    const [first, second] = apple.seen;
    expect(second!.headers.authorization).toBe(first!.headers.authorization);

    config = { ...config, keyId: "ZZZ999YYYX", topic: "app.example.other" };
    expect(await sender.send(device, msg)).toEqual({ ok: true });
    const third = apple.seen[2]!;
    expect(third.headers["apns-topic"]).toBe("app.example.other");
    expect(verifyEs256(String(third.headers.authorization).replace(/^bearer /, ""), publicKey)).toMatchObject({ kid: "ZZZ999YYYX" });
    sender.close();
  });

  it("reports a gone device token and refreshes an expired provider token", async () => {
    const apple = await fakeApns((n) => (n === 1 ? { status: 403, reason: "ExpiredProviderToken" } : n === 2 ? { status: 200 } : { status: 410, reason: "Unregistered" }));
    let now = 1_800_000_000_000;
    const sender = createApnsSender({ vault: fakeVault({ apns: { key: p8, keyId: "ABC123DEFG", teamId: "TEAM123456", topic: "app.x" } }), config: { loginId: "apns", origin: apple.origin }, now: () => (now += 1000) });
    expect(await sender.send(device, msg)).toEqual({ ok: true });
    expect(apple.seen[0]!.headers.authorization).not.toBe(apple.seen[1]!.headers.authorization);
    expect(await sender.send(device, msg)).toEqual({ ok: false, gone: true, error: "APNs: Unregistered" });
    sender.close();
  });

  it("shortens a long body to Apple's 4096-byte payload limit", async () => {
    const apple = await fakeApns(() => ({ status: 200 }));
    const sender = createApnsSender({ vault: fakeVault({ apns: { key: p8, keyId: "ABC123DEFG", teamId: "TEAM123456", topic: "app.x" } }), config: { loginId: "apns", origin: apple.origin } });
    expect(await sender.send(device, { ...msg, body: "é".repeat(4000) })).toEqual({ ok: true });
    sender.close();
    expect(Buffer.byteLength(apple.seen[0]!.body)).toBeLessThanOrEqual(4096);
    expect((JSON.parse(apple.seen[0]!.body) as { aps: { alert: { body: string } } }).aps.alert.body.endsWith("…")).toBe(true);
  });

  it("stays off without a key in the vault", async () => {
    const sender = createApnsSender({ vault: fakeVault(), config: { loginId: "apns", topic: "app.x" } });
    expect(await sender.configured()).toBe(false);
    expect(await sender.send(device, msg)).toEqual({ ok: false, gone: false, error: "APNs not configured" });
  });
});
