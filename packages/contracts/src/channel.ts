import { z } from "zod";
import { Id, Timestamp } from "./common.ts";
import { TaskOutcome } from "./task.ts";

export const ChannelKind = z.enum(["app", "telegram", "whatsapp", "email", "discord", "slack", "signal", "voice"]);
export type ChannelKind = z.infer<typeof ChannelKind>;

export const InboundMessage = z.object({
  id: Id,
  channel: ChannelKind,
  /** Channel-specific sender id. Unknown senders must be paired first. */
  senderId: z.string(),
  paired: z.boolean(),
  toAgentId: Id.optional(),
  threadId: Id.optional(),
  text: z.string(),
  attachments: z.array(z.object({ name: z.string(), mime: z.string(), path: z.string() })).default([]),
  at: Timestamp,
});
export type InboundMessage = z.infer<typeof InboundMessage>;

export const OutboundMessage = z.object({
  channel: ChannelKind,
  to: z.string(),
  fromAgentId: Id.optional(),
  threadId: Id.optional(),
  text: z.string(),
  /** Approval buttons etc. */
  actions: z.array(z.object({ id: z.string(), label: z.string() })).default([]),
  priority: z.enum(["low", "normal", "high", "urgent"]).default("normal"),
});
export type OutboundMessage = z.infer<typeof OutboundMessage>;

export const Device = z.object({
  id: Id,
  name: z.string(),
  platform: z.enum(["ios", "android", "web", "desktop"]),
  /** APNs token or Web Push subscription JSON. Never leaves the engine (see DeviceView). */
  pushToken: z.string().optional(),
  pairedAt: Timestamp,
  lastSeenAt: Timestamp.optional(),
  revoked: z.boolean().default(false),
});
export type Device = z.infer<typeof Device>;

/** A device as the API and ChannelGateway.devices() show it: push subscriptions hold keys, so only hasPush. */
export const DeviceView = Device.omit({ pushToken: true }).extend({ hasPush: z.boolean() });
export type DeviceView = z.infer<typeof DeviceView>;

/** Paired chat senders: only owners may press approval buttons. */
export const SenderRole = z.enum(["owner", "member"]);
export type SenderRole = z.infer<typeof SenderRole>;

export const ChannelSender = z.object({
  channel: ChannelKind,
  senderId: z.string(),
  displayName: z.string().optional(),
  role: SenderRole,
  pairedAt: Timestamp,
  revoked: z.boolean().default(false),
  threadId: Id.optional(),
});
export type ChannelSender = z.infer<typeof ChannelSender>;

export const ChannelStatus = z.object({
  kind: ChannelKind,
  state: z.enum(["stopped", "running", "error"]),
  error: z.string().optional(),
});
export type ChannelStatus = z.infer<typeof ChannelStatus>;

/**
 * Settings.channels. Secrets (bot token, mail passwords) live in vault logins referenced by loginId and are set
 * through PUT /logins/:id/secret. ChannelGateway.configure applies a change without a restart.
 */
export const ChannelSettings = z.object({
  telegram: z.object({
    enabled: z.boolean().default(false),
    /** Login whose secret holds { token } from BotFather. */
    loginId: Id.optional(),
    takesNotifications: z.boolean().default(true),
  }).optional(),
  email: z.object({
    enabled: z.boolean().default(false),
    address: z.string(),
    smtp: z.object({ host: z.string(), port: z.number().int().positive(), secure: z.boolean().optional(), loginId: Id }),
    imap: z.object({ host: z.string(), port: z.number().int().positive(), secure: z.boolean().optional(), loginId: Id, mailbox: z.string().optional() }).optional(),
    takesNotifications: z.boolean().default(false),
  }).optional(),
});
export type ChannelSettings = z.infer<typeof ChannelSettings>;

/** One conversation thread with an agent (chat UI, Telegram chat, …). */
export const Thread = z.object({
  id: Id,
  agentId: Id,
  title: z.string(),
  channel: ChannelKind.default("app"),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type Thread = z.infer<typeof Thread>;

export const Message = z.object({
  id: Id,
  threadId: Id,
  role: z.enum(["user", "agent", "system"]),
  agentId: Id.optional(),
  runId: Id.optional(),
  text: z.string(),
  /** Structured cards; known types and their data are in CardData, unknown types render as key/value. */
  cards: z.array(z.object({ type: z.string(), data: z.record(z.string(), z.unknown()) })).default([]),
  at: Timestamp,
});
export type Message = z.infer<typeof Message>;

/** Data of the card types producers and the dashboard agree on (Message.cards[].type -> data schema). */
export const CardData = {
  table: z.object({
    title: z.string().optional(),
    columns: z.array(z.string()),
    rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))),
  }),
  approval: z.object({ approvalId: Id }),
  proposal: z.object({ decisionId: Id }),
  goal: z.object({ goalId: Id }),
  change: z.object({ changeId: Id }),
  /** A task started from this thread finished (top-level tasks; the message text is its summary). */
  "task-result": z.object({ taskId: Id, outcome: TaskOutcome }),
  /** A task asks the person something; an answer in the same thread lets it continue. */
  "task-question": z.object({ taskId: Id, options: z.array(z.string()).optional() }),
} as const;
export type CardType = keyof typeof CardData;
