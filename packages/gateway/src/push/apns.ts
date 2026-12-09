// Adapted from TeamBot 4 server/modules/mobile/apns.ts (Apache-2.0, Copyright TeamBot contributors).
import crypto from "node:crypto";
import http2 from "node:http2";
import type { Device, Vault } from "@teambot/contracts";
import type { PushMessage, PushResult, PushSender } from "../types.ts";
import { fitPayload } from "./fit.ts";

/**
 * Apple Push Notification service for the iPhone app: token-based auth (ES256 JWT signed with the app maker's .p8
 * key) over HTTP/2. The key belongs to whoever builds and ships the app; it is read from the Vault, never from a file
 * or the environment, and never logged.
 */
export interface ApnsConfig {
  /** Vault login whose secret holds `key` (the .p8 PEM) and optionally `keyId`, `teamId`, `topic`. */
  loginId: string;
  keyId?: string;
  teamId?: string;
  /** The app's bundle id. */
  topic?: string;
  /** TestFlight and App Store builds use production. A device token prefixed "sandbox:" always goes to sandbox. */
  environment?: "production" | "sandbox";
  /** Test seam: e.g. http://127.0.0.1:port for an h2c fake. */
  origin?: string;
}

export interface ApnsSenderDeps {
  vault: Pick<Vault, "getSecret">;
  /** Read on every send, so settings saved in the dashboard (and a new key in the vault) apply without a restart. */
  config: ApnsConfig | (() => ApnsConfig | undefined);
  now?: () => number;
}

export interface ApnsSender extends PushSender {
  configured(): Promise<boolean>;
  close(): void;
}

const TOKEN = /^(sandbox:)?([0-9a-f]{32,200})$/i;
const APNS_MAX_PAYLOAD = 4096;
/** Apple rejects provider tokens older than an hour and throttles refreshes more often than every 20 minutes. */
const JWT_REFRESH_MS = 40 * 60_000;

export function isApnsToken(pushToken: string): boolean {
  return TOKEN.test(pushToken);
}

export function apnsJwt(key: crypto.KeyObject, keyId: string, teamId: string, nowMs: number): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const data = `${enc({ alg: "ES256", kid: keyId })}.${enc({ iss: teamId, iat: Math.floor(nowMs / 1000) })}`;
  const sig = crypto.sign("sha256", Buffer.from(data), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
  return `${data}.${sig}`;
}

export function createApnsSender(deps: ApnsSenderDeps): ApnsSender {
  const now = deps.now ?? Date.now;
  const config = () => (typeof deps.config === "function" ? deps.config() : deps.config);
  let creds: { key: crypto.KeyObject; keyId: string; teamId: string; topic: string; config: ApnsConfig; fingerprint: string } | undefined;
  let jwt: { token: string; at: number } | undefined;
  const sessions = new Map<string, http2.ClientHttp2Session>();

  /** The key and ids as they are now; the provider token is kept while they stay the same (Apple throttles new ones). */
  async function load() {
    const cfg = config();
    if (!cfg) return undefined;
    const s = await deps.vault.getSecret(cfg.loginId);
    const pem = s?.key ?? s?.p8;
    const keyId = cfg.keyId ?? s?.keyId;
    const teamId = cfg.teamId ?? s?.teamId;
    const topic = cfg.topic ?? s?.topic;
    if (!pem || !keyId || !teamId || !topic) return undefined;
    const fingerprint = crypto.createHash("sha256").update(`${keyId}\n${teamId}\n${pem}`).digest("hex");
    if (creds?.fingerprint !== fingerprint) {
      creds = { key: crypto.createPrivateKey(pem), keyId, teamId, topic, config: cfg, fingerprint };
      jwt = undefined;
    } else if (creds.topic !== topic || creds.config !== cfg) {
      creds = { ...creds, topic, config: cfg };
    }
    return creds;
  }

  function bearer(c: NonNullable<typeof creds>, fresh = false): string {
    if (!fresh && jwt && now() - jwt.at < JWT_REFRESH_MS) return jwt.token;
    jwt = { token: apnsJwt(c.key, c.keyId, c.teamId, now()), at: now() };
    return jwt.token;
  }

  function session(origin: string): http2.ClientHttp2Session {
    const open = sessions.get(origin);
    if (open && !open.closed && !open.destroyed) return open;
    const s = http2.connect(origin);
    s.on("error", () => sessions.delete(origin));
    s.on("close", () => sessions.delete(origin));
    s.on("goaway", () => sessions.delete(origin));
    s.unref();
    sessions.set(origin, s);
    return s;
  }

  function post(origin: string, path: string, headers: Record<string, string>, body: string): Promise<{ status: number; reason: string }> {
    return new Promise((resolve) => {
      let req: http2.ClientHttp2Stream;
      try {
        req = session(origin).request({ ":method": "POST", ":path": path, ...headers });
      } catch (err) {
        resolve({ status: 0, reason: err instanceof Error ? err.message : "connect failed" });
        return;
      }
      let status = 0;
      let data = "";
      req.setTimeout(15_000, () => {
        req.close();
        resolve({ status: 0, reason: "timeout" });
      });
      req.on("response", (h) => (status = Number(h[":status"]) || 0));
      req.setEncoding("utf8");
      req.on("data", (c: string) => (data += c));
      req.on("end", () => {
        let reason = "";
        try {
          reason = (JSON.parse(data || "{}") as { reason?: string }).reason ?? "";
        } catch {
          reason = "";
        }
        resolve({ status, reason });
      });
      req.on("error", (err) => resolve({ status: 0, reason: err.message }));
      req.end(body);
    });
  }

  return {
    kind: "apns",
    accepts: (d: Device) => d.platform === "ios" && !!d.pushToken && isApnsToken(d.pushToken),
    configured: async () => !!(await load().catch(() => undefined)),
    async send(d: Device, msg: PushMessage): Promise<PushResult> {
      const c = await load().catch(() => undefined);
      if (!c) return { ok: false, gone: false, error: "APNs not configured" };
      const m = TOKEN.exec(d.pushToken ?? "");
      if (!m) return { ok: false, gone: true, error: "not an APNs device token" };
      const sandbox = !!m[1] || c.config.environment === "sandbox";
      const origin = c.config.origin ?? (sandbox ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com");
      const tag = msg.tag.slice(0, 64);
      // No category: a notification never carries actions, so nothing is approved from the lock screen; a tap opens
      // the app at kind/approvalId/link (an approval always opens its screen with the explanation and buttons).
      const body = fitPayload(
        (text) =>
          JSON.stringify({
            aps: {
              alert: { title: msg.title.slice(0, 200), body: text },
              sound: "default",
              "thread-id": tag,
              "interruption-level": msg.urgent ? "time-sensitive" : "active",
            },
            kind: msg.kind,
            ...(msg.link ? { link: msg.link } : {}),
            ...(msg.approvalId ? { approvalId: msg.approvalId } : {}),
          }),
        msg.body,
        APNS_MAX_PAYLOAD,
      );
      const headers = (fresh: boolean) => ({
        authorization: `bearer ${bearer(c, fresh)}`,
        "apns-topic": c.topic,
        "apns-push-type": "alert",
        "apns-priority": msg.urgent || msg.kind !== "important-change" ? "10" : "5",
        "apns-expiration": String(Math.floor(now() / 1000) + 4 * 3600),
        "apns-collapse-id": tag,
      });
      const path = `/3/device/${m[2]!.toLowerCase()}`;
      let r = await post(origin, path, headers(false), body);
      if (r.status === 403 && r.reason === "ExpiredProviderToken") r = await post(origin, path, headers(true), body);
      if (r.status === 200) return { ok: true };
      const gone = r.status === 410 || ["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"].includes(r.reason);
      return { ok: false, gone, error: `APNs: ${r.reason || `HTTP ${r.status}`}` };
    },
    close() {
      for (const s of sessions.values()) s.close();
      sessions.clear();
    },
  };
}
