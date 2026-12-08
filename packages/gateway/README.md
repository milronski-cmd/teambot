# @teambot/gateway

Channels and the phone: implements `ChannelGateway` and `Notifier` from `@teambot/contracts` (`services.ts`).

- **Telegram** (grammY, long polling, bot token from the Vault). Private chats only; other bots ignored. Replies sent
  as plain text in chunks of at most 4096 characters. Approvals arrive as inline **approve/deny buttons**; a press
  decides once (`scope "once"`, `via "channel"`, never "always"), only by a paired *owner*, and the buttons are
  replaced by the outcome, also when the approval was decided elsewhere. **Voice notes**, audio, photos and documents
  of paired senders are saved under `<TEAMBOT_HOME>/gateway/media` and passed on as attachments. The update offset
  is stored before handling: a restart never handles a message twice. Unreachable at start: keeps retrying; a
  rejected token: status `error`, no endless retries.
- **E-mail** (nodemailer SMTP + imapflow IMAP poll, behind config). Replies keep the thread (`Re:`, `In-Reply-To`).
  The From header can be forged, so a sender only counts when the receiving server's topmost
  `Authentication-Results` says `dmarc=pass` (or `dkim=pass` for the From domain). Unknown senders never get an
  answer (no backscatter); auto-replies and list mail are ignored (no mail loops). No approvals by e-mail.
- **WhatsApp**: interface and fixed rules only (`src/channels/whatsapp.ts`), no adapter.
- **Unknown senders pair first.** A Telegram stranger gets one short hint per day (at most 30 per hour in total) and
  nothing is passed on; media of strangers is never downloaded. `/pair CODE` or the deep link
  `https://t.me/<bot>?start=CODE` (the `qrPayload` of a `channel-sender` code) pairs them. The gateway refuses to send
  to anyone who has not paired, on every channel. `/new` starts a new conversation thread.
- **Device pairing**: 8-character code (alphabet without 0/O/1/I/L) + QR payload
  `teambot://pair?code=…&host=…`, valid 5 minutes, single use, a new code cancels the open one, a code for one purpose
  cannot be used for the other, 30 wrong codes in 5 minutes block device pairing for 5 minutes (5 per Telegram/e-mail
  sender per 15 minutes). Codes and device tokens (`tbd_…`, 256 bits) are stored as SHA-256 hashes only. Revoking a
  device drops its push token. `devices()` never returns push tokens.
- **Push**: APNs (HTTP/2, ES256 provider token from the `.p8` key in the Vault, refreshed every 40 minutes and on
  `ExpiredProviderToken`) for the iPhone app; Web Push (VAPID + aes128gcm, keys created once in the Vault) for the
  PWA. Tokens the service reports gone are removed. Web Push endpoints are limited to known push services.
- **Notifier — quiet unless useful.** `info` and `summary` are never pushed: they go to the daily summary.
  `needs-you` and `important-change` publish a `notification` event (dashboard, desktop notification) and then:
  at the PC (desktop app reports input in the last 3 minutes and the screen is unlocked) nothing more, but a
  `needs-you` is held and pushed when the user walks away within 30 minutes (or the desktop app stops reporting,
  e.g. the PC sleeps), if it still waits; away or unknown presence → phone push (APNs/Web Push) + paired channel
  owners (Telegram, with buttons for approvals). Quiet hours (`"22:00-07:00"`) defer everything except `urgent` to
  their end (stored, survives restarts); at their end the same presence rules apply. Identical notifications within
  15 minutes are dropped; `important-change` pushes are capped per hour (overflow → summary). Push bodies are
  shortened to fit APNs/Web Push payload limits.
  `approval.requested` events become `needs-you` alerts with buttons; `approval.resolved` closes them everywhere.
  `flushSummary()` sends nothing when there is nothing to say; summary items older than 30 days are dropped.

## Factories and deps

```ts
import { createChannelGateway, createNotifier } from "@teambot/gateway";

const gateway = createChannelGateway({
  db,                       // Db (required): tables gateway_*
  bus,                      // EventBus: agent replies (message.created, role "agent") go back to the channel thread
  vault,                    // Vault (getSecret): needed when channels are configured
  orchestrator,             // Orchestrator (chat): where messages of paired senders go
  approvals,                // ApprovalService (decide): approve/deny buttons
  audit,                    // AuditLog (append): pairing, revokes, channel decisions
  channels: {
    telegram: { loginId: "telegram-bot" },                       // secret { token }
    email: { address: "bot@example.com",
             smtp: { host, port: 465, loginId: "mail-smtp" },     // secret { user, pass }
             imap: { host, port: 993, loginId: "mail-imap" } },
  },
  pairingBaseUrl: () => "http://192.168.1.20:4748",              // put in the device QR
  locale: () => settings.locale,                                 // "nl" | "en" for user-facing channel text
});

const notifier = createNotifier({
  db,                       // Db (required): gateway_summary, gateway_deferred
  bus,                      // EventBus: publishes notification events, listens to approval.* events
  gateway,                  // the gateway above: devices, channel owners, closing buttons
  approvals,                // ApprovalService (pending): held/deferred approvals only go out while pending
  vault,                    // Vault: APNs key, VAPID keys
  push: {
    apns: { loginId: "apns-key", topic: "app.teambot.companion" }, // secret { key: <.p8 PEM>, keyId, teamId }
    webPush: { subject: "mailto:owner@example.com" },
  },
  settings: () => ({ ...settings.notifications, alwaysPhone: false }), // { phone, quietHours, alwaysPhone, summaryToChannels }
  locale: () => settings.locale,
});
await gateway.start();
// desktop app → notifier.reportPresence({ idleSeconds, locked }) every few seconds
// daily routine (automation) → notifier.flushSummary()
```

All deps except `db` are optional. Other optional deps: `onInbound` (replaces the orchestrator route; returns the
thread id), `adapters` (custom or fake adapters, also plain contract `ChannelAdapter`s), `mediaDir`, `promptsDir`,
`pushHosts`, `now`, `log` (gateway); `pushSenders`, `timeZone`, `approvalAlerts`, `maxChangePushesPerHour`, `now`,
`log` (notifier).

Both factories return the contract interface plus extras the server needs (`TeamBotGateway`, `TeamBotNotifier` in
`src/types.ts`): `setPushToken`, `pushTargets`, `senders`, `revokeSender`, `status`, `sendToOwners`,
`closeActions`; `reportPresence`, `where`, `pendingSummary`, `flushSummary`, `webPushPublicKey`, `idle`, `close`.

Model-facing text: `prompts/gateway/inbound-attachments.md` (how attachments are added to a message for the
orchestrator). User-facing channel text: `src/i18n/nl.json`, `src/i18n/en.json`.

## Reused

See `THIRD_PARTY_NOTICES.md`: Web Push, APNs and presence code adapted from TeamBot 4 (`server/modules/mobile`,
Apache-2.0, our own code); pairing and push-routing ideas from the same module; Telegram chunking design from Hermes
(no code).

## Tests

`pnpm vitest run packages/gateway` — no network: a fake Telegram Bot API served through grammY's `fetch` option, a
local HTTP/2 server as fake APNs, a fake push service, fake SMTP/IMAP seams with real RFC 822 parsing, `Db.memory()`
and temp dirs. Includes "doing nothing is right" cases (info never pushed, empty summary sends nothing, strangers
and unverified mail get nothing passed on).

## Nog niet gedaan

- WhatsApp adapter (interface only), Discord, Slack, Signal.
- Telegram: group chats, webhook mode, sending files/images/voice back, streaming a reply by editing one message
  (each agent message is sent once, when `message.created` arrives).
- Voice-note transcription: voice notes are passed on as attachment files; speech-to-text belongs to the
  voice/provider side.
- E-mail: OAuth2 (XOAUTH2) for Gmail/Outlook (user + app password only), IMAP IDLE (polls every 60 s), HTML mail out.
  Not tested against a real mail server (seams are tested; the nodemailer/imapflow wrappers are thin).
- APNs and Web Push are tested against local fakes only, not against Apple or a browser push service.
  APNs environment: per config, or a `sandbox:` prefix on the device token; no automatic detection.
- Android native push (FCM); an Android PWA works through Web Push.
- Scheduling the daily summary: the automation package must call `flushSummary()` from a routine.
- Rate limits and the held-at-the-PC list live in memory (reset on restart); deferred quiet-hours pushes are durable.
- Per-device and per-agent notification preferences; presence is single-user.
- The phone tunnel (iroh/Tailscale, plan 2.1) is not part of this package.
- HTTP routes for the extras (push token update, senders, presence, VAPID key) need contract/API additions; see the
  contract proposals in the final report.
