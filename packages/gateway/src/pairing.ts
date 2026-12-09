import { Device, DeviceView, newId, type ChannelKind, type ChannelSender, type SenderRole } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { helloProof, isPairingCode, newDeviceToken, newPairingCode, normalizePairingCode, sha256 } from "./codes.ts";
import type { PairingPurpose, StoredSender } from "./types.ts";

export const PAIRING_TTL_MS = 5 * 60_000;
const SEEN_WRITE_EVERY_MS = 60_000;

interface DeviceRow {
  id: string;
  name: string;
  platform: string;
  push_token: string | null;
  paired_at: string;
  last_seen_at: string | null;
  revoked: number;
}

interface SenderRow {
  channel: string;
  sender_id: string;
  reply_to: string;
  display_name: string | null;
  role: string;
  paired_at: string;
  revoked: number;
  thread_id: string | null;
}

const toDevice = (r: DeviceRow, withPushToken: boolean): Device =>
  Device.parse({
    id: r.id,
    name: r.name,
    platform: r.platform,
    ...(withPushToken && r.push_token ? { pushToken: r.push_token } : {}),
    pairedAt: r.paired_at,
    ...(r.last_seen_at ? { lastSeenAt: r.last_seen_at } : {}),
    revoked: r.revoked === 1,
  });

const toView = (r: DeviceRow): DeviceView =>
  DeviceView.parse({
    id: r.id,
    name: r.name,
    platform: r.platform,
    pairedAt: r.paired_at,
    ...(r.last_seen_at ? { lastSeenAt: r.last_seen_at } : {}),
    revoked: r.revoked === 1,
    hasPush: !!r.push_token,
  });

const toSender = (r: SenderRow): StoredSender => ({
  channel: r.channel as ChannelKind,
  senderId: r.sender_id,
  replyTo: r.reply_to,
  ...(r.display_name ? { displayName: r.display_name } : {}),
  role: r.role === "member" ? "member" : "owner",
  pairedAt: r.paired_at,
  revoked: r.revoked === 1,
  ...(r.thread_id ? { threadId: r.thread_id } : {}),
});

/** The contract shape (no reply address). */
export const senderView = (s: StoredSender): ChannelSender => ({
  channel: s.channel,
  senderId: s.senderId,
  ...(s.displayName ? { displayName: s.displayName } : {}),
  role: s.role,
  pairedAt: s.pairedAt,
  revoked: s.revoked,
  ...(s.threadId ? { threadId: s.threadId } : {}),
});

const DEFAULT_NAMES: Record<Device["platform"], string> = { ios: "iPhone", android: "Android", web: "Browser", desktop: "Desktop" };

/** Pairing codes, devices and channel senders. Codes and device tokens are stored only as SHA-256 hashes. */
export class PairingStore {
  private readonly db: Db;
  private readonly now: () => Date;
  private lastSeenWrite = new Map<string, number>();

  constructor(db: Db, now: () => Date) {
    this.db = db;
    this.now = now;
  }

  /** A new code makes every open code of the same purpose useless: at most one valid code at a time. */
  createCode(purpose: PairingPurpose, role: SenderRole): { code: string; expiresAt: string } {
    const created = this.now();
    const expiresAt = new Date(created.getTime() + PAIRING_TTL_MS).toISOString();
    let code = newPairingCode();
    while (this.db.get("SELECT 1 FROM gateway_pairing_codes WHERE code_hash = ?", [sha256(code)])) code = newPairingCode();
    this.db.tx(() => {
      this.db.run("UPDATE gateway_pairing_codes SET cancelled = 1 WHERE purpose = ? AND used_at IS NULL AND cancelled = 0", [purpose]);
      this.db.run(
        "INSERT INTO gateway_pairing_codes (code_hash, purpose, role, created_at, expires_at) VALUES (?, ?, ?, ?, ?)",
        [sha256(code), purpose, role, created.toISOString(), expiresAt],
      );
    });
    return { code, expiresAt };
  }

  /** Single use: consumes the code atomically. Unknown, used, cancelled, expired and wrong-purpose look the same. */
  consume(raw: string, purpose: PairingPurpose): { role: SenderRole } | undefined {
    const code = normalizePairingCode(raw);
    if (!isPairingCode(code)) return undefined;
    const hash = sha256(code);
    const at = this.now().toISOString();
    return this.db.tx(() => {
      const row = this.db.get<{ purpose: string; role: string; expires_at: string; used_at: string | null; cancelled: number }>(
        "SELECT purpose, role, expires_at, used_at, cancelled FROM gateway_pairing_codes WHERE code_hash = ?",
        [hash],
      );
      if (!row || row.purpose !== purpose || row.used_at || row.cancelled || row.expires_at <= at) return undefined;
      const res = this.db.run("UPDATE gateway_pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND cancelled = 0", [at, hash]);
      if (res.changes !== 1) return undefined;
      return { role: row.role === "member" ? ("member" as const) : ("owner" as const) };
    });
  }

  // ── devices ──────────────────────────────────────────────────────────────────────────────

  addDevice(input: { name: string; platform: Device["platform"]; pushToken?: string }): { device: DeviceView; token: string } {
    const token = newDeviceToken();
    const id = newId("dev");
    const name = input.name.trim().slice(0, 60) || DEFAULT_NAMES[input.platform];
    this.db.run(
      "INSERT INTO gateway_devices (id, name, platform, push_token, token_hash, paired_at) VALUES (?, ?, ?, ?, ?, ?)",
      [id, name, input.platform, input.pushToken ?? null, sha256(token), this.now().toISOString()],
    );
    return { device: this.view(id)!, token };
  }

  private row(id: string): DeviceRow | undefined {
    return this.db.get<DeviceRow>("SELECT * FROM gateway_devices WHERE id = ?", [id]);
  }

  /** With the push token: only for the Notifier and push-token validation, never for the API. */
  device(id: string): Device | undefined {
    const r = this.row(id);
    return r ? toDevice(r, true) : undefined;
  }

  view(id: string): DeviceView | undefined {
    const r = this.row(id);
    return r ? toView(r) : undefined;
  }

  devices(): DeviceView[] {
    return this.db.all<DeviceRow>("SELECT * FROM gateway_devices ORDER BY revoked, COALESCE(last_seen_at, paired_at) DESC").map(toView);
  }

  /** Active devices that have a push token (for the Notifier). */
  pushTargets(): Device[] {
    return this.db
      .all<DeviceRow>("SELECT * FROM gateway_devices WHERE revoked = 0 AND push_token IS NOT NULL")
      .map((r) => toDevice(r, true));
  }

  /** Revoking also drops the push token: a revoked device never gets another notification. */
  revokeDevice(id: string): DeviceView | undefined {
    const at = this.now().toISOString();
    const done = this.db.run("UPDATE gateway_devices SET revoked = 1, revoked_at = ?, push_token = NULL WHERE id = ? AND revoked = 0", [at, id]).changes > 0;
    return done ? this.view(id) : undefined;
  }

  /** Hello proof for an unrevoked device, undefined for any other id. */
  helloProof(id: string, nonce: string): string | undefined {
    const r = this.db.get<{ token_hash: string }>("SELECT token_hash FROM gateway_devices WHERE id = ? AND revoked = 0", [id]);
    return r ? helloProof(r.token_hash, id, nonce) : undefined;
  }

  verifyToken(token: string): Device | undefined {
    if (!token.startsWith("tbd_") || token.length > 100) return undefined;
    const r = this.db.get<DeviceRow>("SELECT * FROM gateway_devices WHERE token_hash = ? AND revoked = 0", [sha256(token)]);
    if (!r) return undefined;
    const now = this.now();
    const last = this.lastSeenWrite.get(r.id) ?? 0;
    if (now.getTime() - last >= SEEN_WRITE_EVERY_MS) {
      this.lastSeenWrite.set(r.id, now.getTime());
      this.db.run("UPDATE gateway_devices SET last_seen_at = ? WHERE id = ?", [now.toISOString(), r.id]);
      r.last_seen_at = now.toISOString();
    }
    return toDevice(r, false);
  }

  setPushToken(id: string, pushToken: string | undefined): DeviceView | undefined {
    const res = this.db.run("UPDATE gateway_devices SET push_token = ? WHERE id = ? AND revoked = 0", [pushToken ?? null, id]);
    return res.changes ? this.view(id) : undefined;
  }

  // ── channel senders ──────────────────────────────────────────────────────────────────────

  sender(channel: ChannelKind, senderId: string): StoredSender | undefined {
    const r = this.db.get<SenderRow>("SELECT * FROM gateway_senders WHERE channel = ? AND sender_id = ?", [channel, senderId]);
    return r ? toSender(r) : undefined;
  }

  activeSender(channel: ChannelKind, senderId: string): StoredSender | undefined {
    const s = this.sender(channel, senderId);
    return s && !s.revoked ? s : undefined;
  }

  /** Pairing again after a revoke re-activates the sender and starts a fresh thread. */
  addSender(s: { channel: ChannelKind; senderId: string; replyTo: string; displayName?: string; role: SenderRole }): StoredSender {
    this.db.run(
      `INSERT INTO gateway_senders (channel, sender_id, reply_to, display_name, role, paired_at, revoked, thread_id)
       VALUES (?, ?, ?, ?, ?, ?, 0, NULL)
       ON CONFLICT(channel, sender_id) DO UPDATE SET reply_to = excluded.reply_to, display_name = excluded.display_name,
         role = excluded.role, paired_at = excluded.paired_at, revoked = 0, thread_id = NULL`,
      [s.channel, s.senderId, s.replyTo, s.displayName ?? null, s.role, this.now().toISOString()],
    );
    return this.sender(s.channel, s.senderId)!;
  }

  senders(): StoredSender[] {
    return this.db.all<SenderRow>("SELECT * FROM gateway_senders ORDER BY revoked, paired_at DESC").map(toSender);
  }

  revokeSender(channel: ChannelKind, senderId: string): StoredSender | undefined {
    const done = this.db.run("UPDATE gateway_senders SET revoked = 1, thread_id = NULL WHERE channel = ? AND sender_id = ? AND revoked = 0", [channel, senderId]).changes > 0;
    return done ? this.sender(channel, senderId) : undefined;
  }

  setThread(channel: ChannelKind, senderId: string, threadId: string | undefined): void {
    this.db.run("UPDATE gateway_senders SET thread_id = ? WHERE channel = ? AND sender_id = ?", [threadId ?? null, channel, senderId]);
  }

  sendersByThread(threadId: string): StoredSender[] {
    return this.db.all<SenderRow>("SELECT * FROM gateway_senders WHERE thread_id = ? AND revoked = 0", [threadId]).map(toSender);
  }

  activeRecipient(channel: ChannelKind, replyTo: string): StoredSender | undefined {
    const r = this.db.get<SenderRow>("SELECT * FROM gateway_senders WHERE channel = ? AND reply_to = ? AND revoked = 0", [channel, replyTo]);
    return r ? toSender(r) : undefined;
  }

  owners(): StoredSender[] {
    return this.db.all<SenderRow>("SELECT * FROM gateway_senders WHERE role = 'owner' AND revoked = 0").map(toSender);
  }
}
