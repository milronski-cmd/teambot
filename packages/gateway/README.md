# @teambot/gateway

Channels and the phone: implements `ChannelGateway` and `Notifier` from `@teambot/contracts` (`services.ts`).

- **Telegram** (grammY, long polling, bot token from the vault login in `Settings.channels.telegram.loginId`).
  Private chats only; other bots ignored. Replies sent as plain text in chunks of at most 4096 characters. Approvals
  arrive as inline **approve/deny buttons**, only for paired *owners*; a press decides once (`scope "once"`,
  `via "channel"`, never "always"), and the buttons are replaced by the outcome, also when the approval was decided
  elsewhere. **Voice notes**, audio, photos and documents of paired senders are saved under `mediaDir` and passed to
  `orchestrator.chat` as `attachments` (never as paths in the text). The update offset is stored before handling: a
  restart never handles a message twice. Unreachable at start: keeps retrying; a rejected token: status `error`, no
  endless retries.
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
  cannot be used for the other. Wrong device codes are limited **per client** (`redeemPairingCode(code, device,
  { clientKey })`, the server passes the caller's address): 10 in 5 minutes block that client for 5 minutes, while
  100 from all clients together block everyone (backstop against many addresses). Blocked: `GatewayError`
  `rate-limited` (429). Unknown or expired code: `undefined`. Invalid platform or push token: `GatewayError` 400
  (`invalid-platform`, `invalid-push-token`) before the code is used. Telegram/e-mail senders: 5 wrong codes per
  15 minutes. Codes and device tokens (`tbd_…`, 256 bits) are stored as SHA-256 hashes only. Revoking a device drops
  its push token. `devices()` returns `DeviceView` (`hasPush`, never the token); `pushTargets()` (package-level, for
  the Notifier only) has the tokens. Every pairing and revoke publishes `pairing.changed` and goes to the audit log
  with an `actor.*` name (`user`, `user:<deviceId>`, `channel:<kind>:<senderId>`).
- **Channels from the settings, no restart**: `configure(Settings.channels)` starts, stops or restarts the Telegram
  and e-mail adapters. Credentials come from the vault logins the settings name (`telegram.loginId` → `{ token }`;
  `email.smtp.loginId` / `email.imap.loginId` → `{ user, pass }`). An adapter restarts when its settings or its
  secret changed (the secret is compared by hash) or when it is in error; an unchanged healthy channel is left
  alone. Call `configure` again after `PUT /logins/:id/secret` to pick up a new token. `status()` lists every channel
  in the settings (disabled = `stopped`) with the reason when it cannot run, in the user's language. A custom
  adapter in `deps.adapters` wins over the settings for its channel.
- **Rate limits and held alerts are stored** (`gateway_hits`, `gateway_held`): a restart does not give a code
  guesser, a chatty sender or an agent a fresh budget, and a needs-you held while the user sits at the PC is still
  pushed after a restart once nobody reports being at the PC.
- **Push**: APNs (HTTP/2, ES256 provider token from the `.p8` key in the Vault, refreshed every 40 minutes and on
  `ExpiredProviderToken`) for the iPhone app; Web Push (VAPID + aes128gcm, keys created once in the Vault) for the
  PWA. Tokens the service reports gone are removed. Web Push endpoints are limited to known push services. The APNs
  config may be a getter, read on every send (the server reads it from `Settings.push.apns`); a changed key or id
  makes a new provider token. Payload: `aps` (alert, sound, `thread-id`, `interruption-level`) plus `kind`,
  `approvalId?` and `link?` (a dashboard path), the fields the app routes on. No `category`: a notification has no
  actions, an approval is only decided in the app. `testPush()` sends one test notification (`kind: "test"`) to
  every push target now, regardless of presence, quiet hours and the phone setting, and reports per device.
- **Notifier — quiet unless useful.** `info` and `summary` are never pushed: they go to the daily summary.
  `needs-you` and `important-change` publish a `notification` event (dashboard, desktop notification) and then:
  at the PC (desktop shell reports input in the last 3 minutes and the screen is unlocked) nothing more, but a
  `needs-you` is held and pushed when the user walks away within 30 minutes (or the shell stops reporting for 90 s,
  e.g. the PC sleeps), if it still waits; away or unknown presence → phone push (APNs/Web Push) + paired channel
  owners (Telegram, with buttons for approvals). Quiet hours (`"22:00-07:00"`) defer everything except `urgent` to
  their end (stored, survives restarts); at their end the same presence rules apply. Identical notifications within
  15 minutes are dropped; `important-change` pushes are capped per hour (overflow → summary). Push bodies are
  shortened to fit APNs/Web Push payload limits.
  `approval.requested` events become `needs-you` alerts with buttons (nobody else notifies for approvals);
  `approval.resolved` closes them everywhere.
- **`notify` platform tool** (`createGatewayTools(notifier)`, action `internal`, base): an agent tells the person
  something. Only `info` (→ daily summary) or `important-change` (→ alert); no `needs-you` (questions go through
  `ask_user`, approvals through the gate) and no `urgent` (agents never break through quiet hours). The agent's name
  is put before the title and the link points at its run (`/runs?task=…&run=…`); agents cannot set links. Per agent
  and day: 3 important changes (more → summary) and 20 notices (more → refused), stored. Description and the texts
  the tool returns: `prompts/gateway/tools.md`.
- **Daily summary** = system job `notifier.summary`: `createSummaryJob(notifier)` is the handler the composition
  root registers (`JOB_KIND.summaryFlush`) for its daily system routine. It sends nothing when there is nothing to
  say (`RoutineResult.nothing`) and prunes old rows (buttons older than 30 days, expired limiter hits, old pairing
  codes, summary items older than 30 days, stale held alerts) so a long-running engine stays bounded.

## Factories and deps

```ts
import { createChannelGateway, createGatewayTools, createNotifier, createSummaryJob } from "@teambot/gateway";

const gateway = createChannelGateway({
  db,                       // Db (required): tables gateway_*
  bus,                      // EventBus: agent replies (message.created, role "agent") back to the channel thread;
                            //   publishes pairing.changed and system events
  vault,                    // Vault (getSecret): channel credentials
  orchestrator,             // Orchestrator (chat): messages of paired senders, attachments as attachments
  approvals,                // ApprovalService (decide): approve/deny buttons (owners only, via "channel")
  audit,                    // AuditLog (append): pairing, revokes, channel decisions
  channels: settings.channels,                                    // applied by start() unless configure() ran first
  mediaDir: join(home, "gateway", "media"),                       // saved channel attachments
  pairingBaseUrl: () => `http://192.168.1.20:${DEFAULT_ENGINE_PORT}`, // put in the device QR
  locale: () => settings.locale,                                  // "nl" | "en" for user-facing text
});
const notifier = createNotifier({
  db, bus, gateway, approvals, vault,
  push: {
    apns: () => ({ loginId: "push-apns", keyId, teamId, topic: "app.teambot.companion" }), // secret { key: <.p8 PEM> }
    webPush: { subject: "mailto:owner@example.com" },
  },
  settings: () => settings.notifications,                         // { phone, quietHours } (+ alwaysPhone, summaryToChannels)
  locale: () => settings.locale,
});
for (const t of createGatewayTools(notifier, { promptsDir: join(resourcesDir, "prompts", "gateway") })) gate.register(t.descriptor, t.handler, t);
scheduler.registerHandler(JOB_KIND.summaryFlush, createSummaryJob(notifier, { locale: () => settings.locale }));
await gateway.configure(settings.channels);
await gateway.start();
// settings saved          → gateway.configure(settings.channels)
// POST /presence          → notifier.reportPresence(p)  (returns Where)
// POST /devices/pair      → gateway.redeemPairingCode(code, device, { clientKey: remoteAddress })
// shutdown                → gateway.stop(); notifier.close()
```

All deps except `db` are optional. Other optional deps: `onInbound` (replaces the orchestrator route; returns the
thread id), `adapters` (custom or fake adapters, also plain contract `ChannelAdapter`s), `channelOptions` (what the
settings do not carry: a Bot API root or test `fetch`, mail-server `authServId`, poll interval, test seams),
`pushHosts`, `now`, `log` (gateway); `pushSenders`, `timeZone`, `approvalAlerts`, `maxChangePushesPerHour`,
`agentLimits`, `now`, `log` (notifier).

Both factories return the contract interface plus package extras (`TeamBotGateway`, `TeamBotNotifier` in
`src/types.ts`): `redeemPairingCode(…, { clientKey })`, `pushTargets`, `sendToOwners`, `closeActions`; `where`,
`notifyFromAgent`, `pendingSummary`, `flushSummary`, `idle`, `close`. Expected failures are `GatewayError`, a
`ServiceError` with an HTTP status (400 invalid platform/push token/settings, 403 recipient not paired, 409 channel
not running, 429 rate-limited).

Model-facing text: `prompts/gateway/tools.md`. User-facing text (channel replies, statuses, system events, summary):
`src/i18n/nl.json`, `src/i18n/en.json`.

## Reused

See `THIRD_PARTY_NOTICES.md`: Web Push, APNs and presence code adapted from TeamBot 4 (`server/modules/mobile`,
Apache-2.0, our own code); pairing and push-routing ideas from the same module; Telegram chunking design from Hermes
(no code).

## Tests

`pnpm vitest run packages/gateway` — no network: a fake Telegram Bot API served through grammY's `fetch` option, a
local HTTP/2 server as fake APNs, a fake push service, minimal IMAP and SMTP servers on 127.0.0.1 that the real
imapflow and nodemailer talk to (the wrappers and the e-mail channel end to end), fake SMTP/IMAP seams with real
RFC 822 parsing, `Db.memory()` and temp dirs. Includes "doing nothing is right" cases (info never pushed, empty
summary sends nothing, strangers and unverified mail get nothing passed on, an unchanged channel is not restarted).

## Nog niet gedaan

Needs another package or outside setup (not faked here):
- WhatsApp, Discord, Slack, Signal: `ChannelSettings` (contracts) has no section for them, so the user could not
  turn them on; WhatsApp also needs a Meta business account and a public webhook (Cloud API) or an unofficial client
  with ban risk. `src/channels/whatsapp.ts` holds the fixed rules for a later adapter (interface only).
- Sending files, images or voice back: `Message` (contracts) has no attachments. Streaming a reply into one Telegram
  message needs a guaranteed link between `run.text` deltas and the final `message.created`.
- Telegram webhook mode needs a public HTTPS address (tunnel); long polling works without one.
- Voice-note transcription belongs to the voice/provider side; voice notes arrive as attachment files.
- E-mail OAuth2 (XOAUTH2 for Gmail/Outlook) needs an OAuth app registration and token refresh; user + app password
  works today.
- APNs, Web Push and Telegram are tested against local fakes only, not against Apple, a browser push service or
  Telegram; the IMAP/SMTP clients against local protocol servers, not a real mail provider. APNs environment: per
  config or a `sandbox:` prefix on the device token.
- Android native push (FCM) needs a Firebase project; an Android PWA works through Web Push.
- The phone tunnel (iroh/Tailscale, plan 2.1) is not part of this package.

Deliberate choices: Telegram private chats only (no groups); IMAP is polled every 60 s (no IDLE); outgoing mail is
plain text; no approvals by e-mail; plain contract `ChannelAdapter`s get no buttons and no notifications (a press
cannot come back through `InboundMessage`); no per-device notification preferences (CONTRACT-DECISIONS §15);
presence is single-user.
