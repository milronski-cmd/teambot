import { z } from "zod";
import { Id, Timestamp } from "./common.ts";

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
  pushToken: z.string().optional(),
  pairedAt: Timestamp,
  lastSeenAt: Timestamp.optional(),
  revoked: z.boolean().default(false),
});
export type Device = z.infer<typeof Device>;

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
  /** Structured cards (tables, approvals, proposals, MCP Apps). */
  cards: z.array(z.object({ type: z.string(), data: z.record(z.string(), z.unknown()) })).default([]),
  at: Timestamp,
});
export type Message = z.infer<typeof Message>;
