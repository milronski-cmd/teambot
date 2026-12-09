import { API_PREFIX, Api, DEVICE_TOKEN_STORAGE_KEY, type DeviceView } from "@teambot/contracts";
import { createApiClient, httpTransport } from "./client.ts";

/** Where a paired browser keeps its device token (the local session never needs it: it comes from GET /session). */
export const DEVICE_TOKEN_KEY = DEVICE_TOKEN_STORAGE_KEY;

export type Credential = { token: string; kind: "session" | "device" };

interface SessionDeps {
  baseUrl?: string;
  fetch?: typeof fetch;
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}

function storageOf(deps: SessionDeps): SessionDeps["storage"] {
  if (deps.storage) return deps.storage;
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

/**
 * Finds the credential for this dashboard. On the PC itself GET /session (loopback only) returns the local session
 * token and sets the session cookie; anywhere else the server refuses it and a device token saved after pairing this
 * browser is used. Undefined when neither exists: the browser has to be paired first.
 */
export async function resolveCredential(deps: SessionDeps = {}): Promise<Credential | undefined> {
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const base = (deps.baseUrl ?? "").replace(/\/$/, "");
  try {
    const res = await doFetch(`${base}${API_PREFIX}${Api.session.path}`, { headers: { accept: "application/json" }, credentials: "same-origin" });
    if (res.ok) {
      const parsed = Api.session.response.safeParse(await res.json());
      if (parsed.success && parsed.data.token) return { token: parsed.data.token, kind: "session" };
    }
  } catch {
    // Not reachable or not loopback: fall back to a paired device token.
  }
  const stored = storageOf(deps)?.getItem(DEVICE_TOKEN_KEY);
  return stored ? { token: stored, kind: "device" } : undefined;
}

/** Pairs this browser as a device with a code from Settings > Devices on the PC and keeps its token. */
export async function pairBrowser(deps: SessionDeps & { code: string; name: string }): Promise<{ device: DeviceView; token: string }> {
  const transport = httpTransport({ ...(deps.baseUrl !== undefined ? { baseUrl: deps.baseUrl } : {}), ...(deps.fetch ? { fetch: deps.fetch } : {}) });
  const api = createApiClient({ transport });
  const res = await api.call("pair", { body: { code: deps.code.replace(/\s+/g, "").toUpperCase(), name: deps.name, platform: "web" } });
  storageOf(deps)?.setItem(DEVICE_TOKEN_KEY, res.token);
  return res;
}

/** Forgets a device token the server no longer accepts (revoked device). */
export function forgetDeviceToken(deps: Pick<SessionDeps, "storage"> = {}): void {
  storageOf(deps)?.removeItem(DEVICE_TOKEN_KEY);
}

/** URL of a streaming route (SSE, MJPEG) with ?access_token=, for places that cannot send headers (<img>). */
export function streamUrl(baseUrl: string, path: string, token: string | undefined, query: Record<string, string> = {}): string {
  const qs = new URLSearchParams(query);
  if (token) qs.set("access_token", token);
  const q = qs.toString();
  return `${baseUrl.replace(/\/$/, "")}${API_PREFIX}${path}${q ? `?${q}` : ""}`;
}
