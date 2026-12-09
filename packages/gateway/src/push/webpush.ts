// Adapted from TeamBot 4 server/modules/mobile/webpush.ts (Apache-2.0, Copyright TeamBot contributors).
import crypto from "node:crypto";
import { nowIso, systemClock, type Clock, type Device, type Vault } from "@teambot/contracts";
import type { PushMessage, PushResult, PushSender } from "../types.ts";
import { fitPayload } from "./fit.ts";

/**
 * Minimal Web Push on node:crypto only:
 *  - RFC 8292 (VAPID): ES256-signed JWT that identifies this server to the push service.
 *  - RFC 8291 + RFC 8188 (aes128gcm): end-to-end encryption of the payload to the browser, so the push service only
 *    ever sees ciphertext.
 * The `web-push` npm package is not used (MPL-2.0).
 */

export const b64u = {
  enc: (b: Buffer | Uint8Array): string => Buffer.from(b).toString("base64url"),
  dec: (s: string): Buffer => Buffer.from(String(s || ""), "base64url"),
};

/** publicKey: 65-byte uncompressed P-256 point; privateKey: 32-byte scalar. Both base64url. */
export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

export function generateVapidKeys(): VapidKeys {
  const { privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = privateKey.export({ format: "jwk" });
  const pub = Buffer.concat([Buffer.from([4]), b64u.dec(jwk.x!), b64u.dec(jwk.y!)]);
  return { publicKey: b64u.enc(pub), privateKey: jwk.d! };
}

function vapidKeyObject(k: VapidKeys): crypto.KeyObject {
  const pub = b64u.dec(k.publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error("invalid VAPID key");
  return crypto.createPrivateKey({
    key: { kty: "EC", crv: "P-256", x: b64u.enc(pub.subarray(1, 33)), y: b64u.enc(pub.subarray(33, 65)), d: k.privateKey },
    format: "jwk",
  });
}

/** `Authorization` header value for one push request (RFC 8292, "vapid" scheme). */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, ttlSec = 12 * 3600, nowSec = Math.floor(Date.now() / 1000)): string {
  const aud = new URL(endpoint).origin;
  const enc = (o: unknown) => b64u.enc(Buffer.from(JSON.stringify(o)));
  const data = `${enc({ typ: "JWT", alg: "ES256" })}.${enc({ aud, exp: nowSec + ttlSec, sub: subject })}`;
  const sig = crypto.sign("sha256", Buffer.from(data), { key: vapidKeyObject(keys), dsaEncoding: "ieee-p1363" });
  return `vapid t=${data}.${b64u.enc(sig)}, k=${keys.publicKey}`;
}

const hmac = (key: Buffer, data: Buffer) => crypto.createHmac("sha256", key).update(data).digest();

function deriveKeys(authSecret: Buffer, ecdhSecret: Buffer, uaPublic: Buffer, asPublic: Buffer, salt: Buffer) {
  const prkKey = hmac(authSecret, ecdhSecret);
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0", "latin1"), uaPublic, asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "latin1")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01", "latin1")).subarray(0, 12);
  return { cek, nonce };
}

export const MAX_PAYLOAD = 3000;
const RECORD_SIZE = 4096;

/** Encrypts a push payload for one subscription (single aes128gcm record). */
export function encryptPayload(payload: Buffer, p256dh: string, auth: string, opts: { salt?: Buffer; asPrivate?: Buffer } = {}): Buffer {
  const uaPublic = b64u.dec(p256dh);
  const authSecret = b64u.dec(auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("invalid p256dh key");
  if (authSecret.length !== 16) throw new Error("invalid auth secret");
  if (payload.length > MAX_PAYLOAD) throw new Error("push payload too large");
  const ecdh = crypto.createECDH("prime256v1");
  if (opts.asPrivate) ecdh.setPrivateKey(opts.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const salt = opts.salt ?? crypto.randomBytes(16);
  const { cek, nonce } = deriveKeys(authSecret, ecdh.computeSecret(uaPublic), uaPublic, asPublic, salt);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21 + asPublic.length);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header.writeUInt8(asPublic.length, 20);
  asPublic.copy(header, 21);
  return Buffer.concat([header, body]);
}

/** Receiver side (what the browser does). Used by tests to verify encryptPayload. */
export function decryptPayload(message: Buffer, uaPrivate: Buffer, uaPublicB64: string, authB64: string): Buffer {
  const salt = message.subarray(0, 16);
  const idlen = message.readUInt8(20);
  const asPublic = message.subarray(21, 21 + idlen);
  const data = message.subarray(21 + idlen);
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.setPrivateKey(uaPrivate);
  const { cek, nonce } = deriveKeys(b64u.dec(authB64), ecdh.computeSecret(asPublic), b64u.dec(uaPublicB64), asPublic, salt);
  const d = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
  let end = plain.length - 1;
  while (end >= 0 && plain[end] === 0) end--;
  if (plain[end] !== 2) throw new Error("invalid padding");
  return plain.subarray(0, end);
}

/** Push services we are willing to POST to (SSRF guard: the endpoint URL comes from a client). */
const PUSH_HOSTS = [/(^|\.)push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/];

export function assertPushEndpoint(raw: string, extraHosts: string[] = []): URL {
  let u: URL;
  try {
    u = new URL(String(raw || ""));
  } catch {
    throw new Error("invalid push endpoint");
  }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) throw new Error("push endpoint must be https");
  const host = u.hostname.toLowerCase();
  if (!PUSH_HOSTS.some((r) => r.test(host)) && !extraHosts.map((h) => h.toLowerCase()).includes(host)) throw new Error("unknown push service");
  return u;
}

export interface WebPushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** A Device.pushToken for a PWA is the browser's PushSubscription as JSON. */
export function parseSubscription(pushToken: string, extraHosts: string[] = []): WebPushSubscription {
  let raw: unknown;
  try {
    raw = JSON.parse(pushToken);
  } catch {
    throw new Error("push subscription is not JSON");
  }
  const s = raw as Partial<WebPushSubscription>;
  const endpoint = typeof s?.endpoint === "string" ? s.endpoint : "";
  const p256dh = typeof s?.keys?.p256dh === "string" ? s.keys.p256dh : "";
  const auth = typeof s?.keys?.auth === "string" ? s.keys.auth : "";
  assertPushEndpoint(endpoint, extraHosts);
  const pk = b64u.dec(p256dh);
  if (pk.length !== 65 || pk[0] !== 4 || b64u.dec(auth).length !== 16) throw new Error("invalid push subscription keys");
  return { endpoint, keys: { p256dh, auth } };
}

export interface WebPushConfig {
  /** `mailto:` or `https:` contact the push services can reach (RFC 8292 `sub`). */
  subject: string;
  /** Vault login that holds the VAPID key pair; created on first use. */
  loginId?: string;
  /** Extra allowed push hosts (tests, self-hosted push services). */
  extraHosts?: string[];
}

export interface WebPushSenderDeps {
  vault: Pick<Vault, "getSecret" | "setSecret" | "upsertLogin">;
  config: WebPushConfig;
  /** Test seam for the push service. */
  fetch?: typeof fetch;
  now?: Clock;
}

export interface WebPushSender extends PushSender {
  /** The VAPID public key the PWA subscribes with (applicationServerKey). */
  publicKey(): Promise<string>;
}

export function createWebPushSender(deps: WebPushSenderDeps): WebPushSender {
  const loginId = deps.config.loginId ?? "gateway-webpush-vapid";
  const extra = deps.config.extraHosts ?? [];
  const fetchFn = deps.fetch ?? fetch;
  const now = deps.now ?? systemClock;
  let keys: Promise<VapidKeys> | undefined;

  /** One load at a time: two first pushes at once must not create two key pairs (the PWA subscribes with one). */
  function vapid(): Promise<VapidKeys> {
    keys ??= loadVapid().catch((err: unknown) => {
      keys = undefined;
      throw err;
    });
    return keys;
  }

  async function loadVapid(): Promise<VapidKeys> {
    const s = await deps.vault.getSecret(loginId);
    if (s?.publicKey && s.privateKey) return { publicKey: s.publicKey, privateKey: s.privateKey };
    const fresh = generateVapidKeys();
    deps.vault.upsertLogin({
      id: loginId,
      label: "Web Push (VAPID)",
      service: "webpush",
      kind: "api-key",
      sites: [],
      allowedAgentIds: [],
      concurrency: "parallel",
      status: "ok",
      createdAt: nowIso(now),
    });
    await deps.vault.setSecret(loginId, { publicKey: fresh.publicKey, privateKey: fresh.privateKey });
    return fresh;
  }

  return {
    kind: "webpush",
    accepts(d: Device) {
      if (!d.pushToken || d.platform === "ios" || d.platform === "desktop") return false;
      try {
        parseSubscription(d.pushToken, extra);
        return true;
      } catch {
        return false;
      }
    },
    publicKey: async () => (await vapid()).publicKey,
    async send(d: Device, msg: PushMessage): Promise<PushResult> {
      try {
        const sub = parseSubscription(d.pushToken ?? "", extra);
        const k = await vapid();
        const make = (text: string) =>
          JSON.stringify({ title: msg.title.slice(0, 200), body: text, link: msg.link, tag: msg.tag, kind: msg.kind, approvalId: msg.approvalId });
        const payload = Buffer.from(fitPayload(make, msg.body, MAX_PAYLOAD));
        const res = await fetchFn(sub.endpoint, {
          method: "POST",
          headers: {
            "content-encoding": "aes128gcm",
            "content-type": "application/octet-stream",
            ttl: String(4 * 3600),
            urgency: msg.urgent || msg.kind !== "important-change" ? "high" : "normal",
            authorization: vapidAuthorization(sub.endpoint, k, deps.config.subject, undefined, Math.floor(now().getTime() / 1000)),
          },
          body: new Uint8Array(encryptPayload(payload, sub.keys.p256dh, sub.keys.auth)),
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
        });
        await res.arrayBuffer().catch(() => undefined);
        if (res.status >= 200 && res.status < 300) return { ok: true };
        if (res.status === 404 || res.status === 410) return { ok: false, gone: true, error: `push subscription gone (HTTP ${res.status})` };
        return { ok: false, gone: false, error: `push service HTTP ${res.status}` };
      } catch (err) {
        return { ok: false, gone: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  };
}
