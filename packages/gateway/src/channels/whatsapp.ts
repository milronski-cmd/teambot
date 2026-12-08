/**
 * WhatsApp: interface only, no adapter yet. Two routes exist and both have a catch:
 *  - WhatsApp Cloud API (official): needs a Meta business account and a public HTTPS webhook, which conflicts with
 *    "local, no extra cloud services" unless the user runs a tunnel.
 *  - WhatsApp Web via Baileys (unofficial): numbers get banned and the link breaks on protocol changes
 *    (OpenClaw has 1,269 WhatsApp issues; see teambot-plan/research/openclaw.md).
 * An implementation is a GatewayAdapter with kind "whatsapp" and these fixed choices:
 *  - repliesToUnknown: false. OpenClaw #834 sent pairing messages to ~20 of a user's contacts after a restart.
 *  - Only 1:1 chats; group messages are ignored.
 *  - Never send to a number that has not paired (the gateway enforces this for every adapter).
 */
export interface WhatsAppConfig {
  mode: "cloud-api" | "web";
  /** Vault login: Cloud API access token + phone number id, or the Baileys auth state. */
  loginId: string;
  phoneNumberId?: string;
  takesNotifications?: boolean;
}
