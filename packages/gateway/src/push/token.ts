import type { Device } from "@teambot/contracts";
import { GatewayError } from "../types.ts";
import { isApnsToken } from "./apns.ts";
import { parseSubscription } from "./webpush.ts";

/**
 * Validates a push token at registration and returns its stored form: an APNs device token (hex, optionally prefixed
 * "sandbox:") for the iPhone app, or a Web Push subscription (JSON) for a PWA.
 */
export function normalizePushToken(platform: Device["platform"], token: string, extraHosts: string[] = []): string {
  const t = token.trim();
  if (platform === "ios" && isApnsToken(t)) {
    const sandbox = t.toLowerCase().startsWith("sandbox:");
    return `${sandbox ? "sandbox:" : ""}${t.replace(/^sandbox:/i, "").toLowerCase()}`;
  }
  if (platform !== "desktop" && t.startsWith("{")) {
    try {
      return JSON.stringify(parseSubscription(t, extraHosts));
    } catch (err) {
      throw new GatewayError("invalid-push-token", err instanceof Error ? err.message : "invalid push subscription");
    }
  }
  throw new GatewayError("invalid-push-token", `push token not valid for platform ${platform}`);
}
