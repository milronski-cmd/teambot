import { isSameOrigin } from "./window.ts";

/** What the dashboard may use: writing to the clipboard and fullscreen. Camera, microphone, location, … never. */
export const ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set(["clipboard-sanitized-write", "fullscreen"]);

export interface PermissionPolicy {
  /** session.setPermissionRequestHandler: a page asks (getUserMedia, requestFullscreen, …). */
  request(permission: string, requestingUrl: string | undefined): boolean;
  /** session.setPermissionCheckHandler: a page queries (navigator.permissions, synchronous checks). */
  check(permission: string, requestingOrigin: string | undefined): boolean;
}

/**
 * One rule for both Electron handlers: only the engine's own origin, and only the listed permissions. Without a
 * check handler Electron answers permission checks with its default (granted), even when every request is denied.
 */
export function createPermissionPolicy(deps: { baseUrl: string; allowed?: ReadonlySet<string> }): PermissionPolicy {
  const allowed = deps.allowed ?? ALLOWED_PERMISSIONS;
  const decide = (permission: string, url: string | undefined) => allowed.has(permission) && !!url && isSameOrigin(url, deps.baseUrl);
  return { request: decide, check: decide };
}
