# Third-party notices — @teambot/gateway

## Code adapted from TeamBot 4 (Apache-2.0, Copyright 2026 TeamBot contributors)

Our own earlier code (repository `teambot`, branch `main`, `server/modules/mobile`). Each adapted file carries a
header naming its source.

| Source (TeamBot 4) | Here | What was taken |
|---|---|---|
| `server/modules/mobile/webpush.ts` | `src/push/webpush.ts` | VAPID (RFC 8292) and aes128gcm payload encryption (RFC 8291/8188), push-host allowlist |
| `server/modules/mobile/apns.ts` | `src/push/apns.ts` | ES256 provider token and the HTTP/2 request; now with the key from the Vault and connection reuse |
| `server/modules/mobile/presence.ts` | `src/presence.ts` | "at the pc / away" from idle seconds and screen lock |

Ideas without code from the same module: one open pairing code at a time, atomic consume, the same answer for
every failed code, failure limiters (`pairing.ts`); approvals held while the user is at the PC and pushed when they
walk away, closing a pushed approval once decided elsewhere, removing push tokens the service reports gone
(`push.ts`).

## Designs only (no code)

- Hermes Agent (MIT, Copyright (c) 2025 Nous Research), `plugins/platforms/telegram`: split replies at 4096 UTF-16
  units on paragraph/line/word boundaries. Our `src/channels/chunk.ts` is a new, simpler implementation (plain text,
  no MarkdownV2).
- OpenMausBot (Apache-2.0), `packages/phone-protocol/src/pairing-code.ts`: a pairing-code alphabet without
  look-alike characters. Our alphabet and code are our own.

## npm dependencies

| Package | Licence | Use |
|---|---|---|
| grammy | MIT | Telegram Bot API client |
| nodemailer | MIT-0 | SMTP |
| imapflow | MIT | IMAP |
| mailparser | MIT | MIME parsing of incoming mail |
