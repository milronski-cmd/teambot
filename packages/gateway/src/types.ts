import type { ChannelGateway, ChannelKind, Device, InboundMessage, Notifier, OutboundMessage } from "@teambot/contracts";

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export const consoleLogger: Logger = {
  info: () => {},
  warn: (msg, data) => console.warn(`[gateway] ${msg}`, data ?? ""),
  error: (msg, data) => console.error(`[gateway] ${msg}`, data ?? ""),
};

export type Attachment = InboundMessage["attachments"][number];

/** What an adapter hands the gateway for every incoming message or button press. */
export interface InboundEnvelope {
  /** `paired` is always false here: only the gateway knows who is paired. */
  message: InboundMessage;
  /** Where an answer goes (Telegram chat id, e-mail address). */
  replyTo: string;
  displayName?: string;
  /** A pressed button: the token the gateway put on it. */
  action?: { token: string; ack(text?: string): Promise<void> };
  /** Attachments are only downloaded after the gateway knows the sender is paired. */
  loadAttachments?: () => Promise<Attachment[]>;
  /** Sender identity could not be verified (e-mail without DKIM/DMARC pass): treated as unknown, cannot pair. */
  unauthenticated?: boolean;
}

export interface AdapterOutbound {
  to: string;
  text: string;
  buttons: { token: string; label: string }[];
  priority: OutboundMessage["priority"];
}

/**
 * Channel adapter as the gateway drives it. Richer than the contract's ChannelAdapter (buttons, lazy attachments,
 * message refs for editing); `fromChannelAdapter` wraps a plain contract adapter.
 */
export interface GatewayAdapter {
  readonly kind: ChannelKind;
  /** Buttons (approvals) can be shown and pressed. */
  readonly supportsActions: boolean;
  /** One short hint may be sent to an unknown sender who wrote first (never on e-mail: backscatter). */
  readonly repliesToUnknown: boolean;
  /** Needs-you notifications may be delivered here (to paired owners). */
  readonly takesNotifications: boolean;
  /** Extra QR payload for channel-sender pairing (Telegram deep link), when the adapter knows one. */
  pairingLink?(code: string): string | undefined;
  start(onInbound: (env: InboundEnvelope) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
  /** Returns a reference to the (last) sent message when the channel has one, for editing buttons later. */
  send(m: AdapterOutbound): Promise<{ ref?: string }>;
  /** Replace a sent message's text and remove its buttons. */
  closeActions?(to: string, ref: string, text: string): Promise<void>;
  /** Live state; an adapter whose credentials were rejected reports "error" instead of retrying forever. */
  status?(): { state: AdapterStatus["state"]; error?: string };
}

export interface ChannelSender {
  channel: ChannelKind;
  senderId: string;
  replyTo: string;
  displayName?: string;
  role: SenderRole;
  pairedAt: string;
  revoked: boolean;
  threadId?: string;
}

// CONTRACT-PROPOSAL: channel senders (people paired on Telegram/e-mail) need a list/revoke API next to devices,
// and createPairingCode needs an optional role. Kept local until contracts move.
export type SenderRole = "owner" | "member";

export type PairingPurpose = "device" | "channel-sender";

export interface AdapterStatus {
  kind: ChannelKind;
  state: "stopped" | "running" | "error";
  error?: string;
}

/**
 * ChannelGateway plus what the Notifier and the HTTP API need from it.
 * CONTRACT-PROPOSAL: setPushToken (APNs tokens rotate; PWA subscriptions renew), senders/revokeSender, status.
 */
export interface TeamBotGateway extends ChannelGateway {
  createPairingCode(purpose: PairingPurpose, opts?: { role?: SenderRole }): { code: string; expiresAt: string; qrPayload: string };
  setPushToken(deviceId: string, pushToken: string | undefined): Device | undefined;
  /** Active devices with their push token. devices() never returns push tokens (they go to the API as-is). */
  pushTargets(): Device[];
  senders(): ChannelSender[];
  revokeSender(channel: ChannelKind, senderId: string): void;
  status(): AdapterStatus[];
  /** Delivers to every paired owner on channels that take notifications. Returns how many got it. */
  sendToOwners(m: { text: string; actions?: { id: string; label: string }[]; group?: string; priority?: OutboundMessage["priority"] }): Promise<number>;
  /** Removes the buttons of every message sent for `group` and shows `note`. Idempotent. */
  closeActions(group: string, note: string): Promise<void>;
}

export interface PresenceReport {
  idleSeconds: number;
  locked: boolean;
}

export type Where = "pc" | "away" | "unknown";

export interface SummaryItem {
  id: string;
  at: string;
  title: string;
  body: string;
  priority: "low" | "normal" | "high" | "urgent";
  reason: "needs-you" | "important-change" | "summary" | "info";
  link?: string;
}

export type NotificationInput = Parameters<Notifier["notify"]>[0];

/**
 * Notifier plus presence reporting and the daily summary.
 * CONTRACT-PROPOSAL: reportPresence (desktop app -> engine), flushSummary (daily routine), approvalId on notify.
 */
export interface TeamBotNotifier extends Notifier {
  reportPresence(r: PresenceReport): Where;
  where(): Where;
  /** Undelivered summary items, oldest first. */
  pendingSummary(): SummaryItem[];
  /** Builds and delivers the daily summary. Says nothing when there is nothing to say. */
  flushSummary(): Promise<{ count: number; text?: string }>;
  /** VAPID public key the PWA subscribes with; undefined when Web Push is not configured. */
  webPushPublicKey(): Promise<string | undefined>;
  /** Resolves when deliveries started so far are done (tests, shutdown). */
  idle(): Promise<void>;
  close(): void;
}

export interface PushMessage {
  title: string;
  body: string;
  link?: string;
  /** Same tag replaces an earlier notification on the device. */
  tag: string;
  kind: "needs-you" | "important-change" | "approval";
  approvalId?: string;
  urgent: boolean;
}

export type PushResult = { ok: true } | { ok: false; gone: boolean; error: string };

export interface PushSender {
  readonly kind: "apns" | "webpush";
  accepts(device: Device): boolean;
  send(device: Device, msg: PushMessage): Promise<PushResult>;
}

export class GatewayError extends Error {
  readonly code: "invalid-push-token" | "invalid-device" | "unknown-channel" | "not-paired" | "rate-limited";
  constructor(code: GatewayError["code"], message: string) {
    super(message);
    this.name = "GatewayError";
    this.code = code;
  }
}
