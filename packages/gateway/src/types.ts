import {
  ServiceError,
  type ChannelGateway,
  type ChannelKind,
  type ChannelStatus,
  type Device,
  type DeviceView,
  type InboundMessage,
  type NotificationInput,
  type Notifier,
  type OutboundMessage,
  type SenderRole,
  type Where,
} from "@teambot/contracts";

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
  status?(): { state: ChannelStatus["state"]; error?: string };
}

export type PairingPurpose = "device" | "channel-sender";

/** A paired chat sender as the gateway stores it: the contract's ChannelSender plus where answers go. */
export interface StoredSender {
  channel: ChannelKind;
  senderId: string;
  replyTo: string;
  displayName?: string;
  role: SenderRole;
  pairedAt: string;
  revoked: boolean;
  threadId?: string;
}

/** ChannelGateway plus what only the Notifier and the composition root use. */
export interface TeamBotGateway extends ChannelGateway {
  /**
   * `clientKey` (the HTTP layer passes the caller's address) gives every client its own failure limit, so one
   * client guessing codes cannot lock out pairing for everyone; a global limit stays as the backstop.
   * Throws GatewayError "rate-limited" (429) while the client or everyone is blocked.
   */
  redeemPairingCode(
    code: string,
    device: Omit<Device, "id" | "pairedAt" | "revoked">,
    opts?: { clientKey?: string },
  ): { device: DeviceView; token: string } | undefined;
  /** The Hello proof (contracts) for an unrevoked device; undefined for an unknown or revoked id. */
  helloProof(deviceId: string, nonce: string): string | undefined;
  /** Active devices with their push token (for the Notifier only; never to the API). */
  pushTargets(): Device[];
  /** Delivers to every paired owner on channels that take notifications. Returns how many got it. */
  sendToOwners(m: { text: string; actions?: { id: string; label: string }[]; group?: string; priority?: OutboundMessage["priority"] }): Promise<number>;
  /** Removes the buttons of every message sent for `group` and shows `note`. Idempotent. */
  closeActions(group: string, note: string): Promise<void>;
}

export interface SummaryItem {
  id: string;
  at: string;
  title: string;
  body: string;
  priority: NotificationInput["priority"];
  reason: NotificationInput["reason"];
  link?: string;
}

/** What an agent may tell the person through the `notify` tool (questions use ask_user, approvals the gate). */
export interface AgentNotice {
  title: string;
  body?: string;
  reason: "info" | "important-change";
  priority?: "low" | "normal" | "high";
}

/**
 * alert: goes out as a notification (pushed or held per presence and quiet hours); summary: waits for the daily
 * summary; duplicate: the same text was sent in the last 15 minutes; rate-limited: refused.
 */
export type AgentNoticeStatus = "alert" | "summary" | "duplicate" | "rate-limited";

/** Notifier plus what the composition root, the notify tool and tests use. */
export interface TeamBotNotifier extends Notifier {
  where(): Where;
  /** An agent's notice, rate-limited per agent (see createGatewayTools). */
  notifyFromAgent(agent: { id: string; name: string }, n: AgentNotice, ctx?: { runId?: string; taskId?: string }): AgentNoticeStatus;
  /** Undelivered summary items, oldest first. */
  pendingSummary(): SummaryItem[];
  /**
   * Builds and delivers the daily summary (system job notifier.summary) and prunes the package's old rows.
   * Says nothing when there is nothing to say.
   */
  flushSummary(): Promise<{ count: number; text?: string }>;
  /** Resolves when deliveries started so far are done (tests, shutdown). */
  idle(): Promise<void>;
  /**
   * Sends a test notification to every paired device with a push token, now: presence, quiet hours and the phone
   * setting do not apply (the person asked for it). A token the push service reports gone is removed.
   */
  testPush(): Promise<PushTestLine[]>;
  close(): void;
}

export interface PushTestLine {
  deviceId: string;
  name: string;
  ok: boolean;
  error?: string;
}

export interface PushMessage {
  title: string;
  body: string;
  link?: string;
  /** Same tag replaces an earlier notification on the device. */
  tag: string;
  /** "test": the dashboard's test notification (no link; a tap just opens the app). */
  kind: "needs-you" | "important-change" | "approval" | "test";
  approvalId?: string;
  urgent: boolean;
}

export type PushResult = { ok: true } | { ok: false; gone: boolean; error: string };

export interface PushSender {
  readonly kind: "apns" | "webpush";
  accepts(device: Device): boolean;
  send(device: Device, msg: PushMessage): Promise<PushResult>;
}

const STATUS = {
  "invalid-push-token": 400,
  "invalid-platform": 400,
  "invalid-settings": 400,
  "not-paired": 403,
  "unknown-channel": 409,
  "rate-limited": 429,
} as const;

/** Expected gateway failures; `status` is the HTTP status apps/server answers with (errorStatus). */
export class GatewayError extends ServiceError {
  declare readonly code: keyof typeof STATUS;
  constructor(code: keyof typeof STATUS, message: string) {
    super(code, STATUS[code], message);
    this.name = "GatewayError";
  }
}
