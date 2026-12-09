export { createChannelGateway, fromChannelAdapter, pairCodeIn, type ChannelGatewayDeps, type ChannelOptions } from "./gateway.ts";
export { createNotifier, type NotifierDeps, type NotifierSettings } from "./notifier.ts";
export { createGatewayTools } from "./tools.ts";
export { createSummaryJob } from "./jobs.ts";
export { createTelegramAdapter, type TelegramAdapterDeps, type TelegramConfig } from "./channels/telegram.ts";
export {
  createEmailAdapter,
  imapflowMailbox,
  nodemailerTransport,
  parseInbound,
  senderAuthenticated,
  stripQuoted,
  type EmailAdapterDeps,
  type EmailConfig,
  type Mailbox,
  type MailTransport,
  type OutgoingMail,
} from "./channels/email.ts";
export type { WhatsAppConfig } from "./channels/whatsapp.ts";
export { chunkText } from "./channels/chunk.ts";
export { createApnsSender, apnsJwt, isApnsToken, type ApnsConfig, type ApnsSender, type ApnsSenderDeps } from "./push/apns.ts";
export { createWebPushSender, encryptPayload, decryptPayload, generateVapidKeys, vapidAuthorization, parseSubscription, type VapidKeys, type WebPushConfig, type WebPushSender, type WebPushSenderDeps } from "./push/webpush.ts";
export { normalizePushToken } from "./push/token.ts";
export { PresenceTracker, whereIs, AWAY_AFTER_S, STALE_MS } from "./presence.ts";
export { parseQuietHours, inQuietHours, quietEnd } from "./quiet-hours.ts";
export { PAIRING_TTL_MS } from "./pairing.ts";
export { CODE_ALPHABET, CODE_LENGTH, normalizePairingCode } from "./codes.ts";
export * from "./types.ts";
