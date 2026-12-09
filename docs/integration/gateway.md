# gateway (createChannelGateway, createNotifier) - integration v2

## Change for contracts v2
- ChannelGateway contract: `createPairingCode(purpose, { role })`, `redeemPairingCode` -> `{ device: DeviceView,
  token }` (undefined for an unknown/expired code; ServiceError 400 for an invalid platform or push token),
  `devices(): DeviceView[]`, `setPushToken`, `senders()`, `revokeSender`, `configure(ChannelSettings)`, `status()`,
  `start()`, `stop()`. Delete the local `TeamBotGateway` extras that are now in the contract.
- `ChannelSettings` from contracts: Telegram bot token in the vault login `telegram.loginId` (`{ token }`), e-mail
  SMTP/IMAP credentials in their logins. `configure` applies a change without a restart.
- Publish `pairing.changed` (device or channel sender, paired or revoked).
- Inbound messages: `orchestrator.chat({ text, threadId, channel, attachments })` (no attachment paths in the text).
  Forward `message.created` with role agent to the channel the thread is bound to.
- Approval buttons only for owner senders; decide with `via: "channel"` or `"phone"`; actors via `actor.*`.
- Notifier contract: `notify`, `reportPresence(p) -> Where`, `webPushPublicKey()`. The Notifier turns
  `approval.requested` into needs-you alerts; nobody else notifies for approvals. `flushSummary` runs as the system
  job `notifier.summary`.
- New platform tool `notify` (internal, base): an agent tells the person something; reason `info` or
  `important-change` only (questions go through `ask_user`, approvals through the gate), rate-limited per agent.

## Finish in-package
- Pairing failure limiter per client: take a client key from the server (`redeemPairingCode(code, device,
  { clientKey })` on the package type), keep the global limit as a backstop.
- Prune `gateway_actions` from the daily summary job, not only at start.
- System event texts through i18n.
