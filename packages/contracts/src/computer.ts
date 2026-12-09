import { z } from "zod";
import type { AgentDefinition } from "./agent.ts";
import { Id, Timestamp } from "./common.ts";

/**
 * Each agent gets its own isolated computer: a Linux desktop container (when WSL2/Podman is
 * available), otherwise a dedicated browser profile only. The user's own Windows screen is
 * opt-in, one agent at a time, with a visible indicator and a stop hotkey.
 */
export const ComputerKind = z.enum(["container", "browser-profile", "host"]);

export const ComputerSession = z.object({
  id: Id,
  agentId: Id,
  kind: ComputerKind,
  state: z.enum(["starting", "ready", "busy", "sleeping", "stopped", "error"]),
  /** Chrome DevTools Protocol endpoint of the agent's browser. */
  cdpUrl: z.string().optional(),
  /** Live view URL for watch & take over: /api/v1/computers/<agentId>/live (see LiveRoutes). */
  viewUrl: z.string().optional(),
  startedAt: Timestamp,
});
export type ComputerSession = z.infer<typeof ComputerSession>;

/**
 * Login vault entry. Secret material is stored encrypted outside this record; agents never see it.
 * Google services always use OAuth/API, never browser cookies.
 * Secret layouts: api-key { apiKey } (providers: see providerLoginId), browser-session { storageState (JSON),
 * savedAt, userAgent, source } read only by packages/computer, password { username, password, totp? }.
 */
export const Login = z.object({
  id: Id,
  label: z.string(),
  service: z.string(),
  kind: z.enum(["oauth", "api-key", "browser-session", "password"]),
  sites: z.array(z.string()).default([]),
  allowedAgentIds: z.array(Id).default([]),
  concurrency: z.union([z.literal("parallel"), z.literal("exclusive"), z.object({ max: z.number().int().positive() })]).default("parallel"),
  status: z.enum(["ok", "expired", "needs-2fa", "needs-login", "error"]).default("needs-login"),
  /** browser-session: page that shows whether the session is still logged in, plus a selector only present when it is. */
  checkUrl: z.string().optional(),
  loggedInSelector: z.string().optional(),
  lastCheckedAt: Timestamp.optional(),
  createdAt: Timestamp,
});
export type Login = z.infer<typeof Login>;

/**
 * The one rule for login access, used by the gate and the computer package alike: a login is usable by an agent
 * when the login lists the agent OR the agent lists the login (both are grants by the person; the dashboard edits
 * both sides together).
 */
export function loginUsableBy(login: Pick<Login, "id" | "allowedAgentIds">, agent: Pick<AgentDefinition, "id" | "access">): boolean {
  return login.allowedAgentIds.includes(agent.id) || agent.access.logins.includes(login.id);
}

/** Who has mouse and keyboard of the user's own PC. Published as host.control on every change. */
export const HostControl = z.object({
  agentId: Id.optional(),
  state: z.enum(["free", "in-use", "waiting-for-idle"]),
  since: Timestamp.optional(),
  /** Agents waiting for their turn, first in line first. */
  queue: z.array(Id).default([]),
  /** After an emergency stop: host input stays blocked until then (or until POST /host/allow). */
  stoppedUntil: Timestamp.optional(),
});
export type HostControl = z.infer<typeof HostControl>;

export const LoginStationState = z.enum(["open", "saved", "cancelled", "failed"]);
export type LoginStationState = z.infer<typeof LoginStationState>;

/** One live-view frame (agent browser or login station). */
export interface Frame {
  data: Uint8Array;
  mime: "image/jpeg";
  width: number;
  height: number;
  /** Epoch milliseconds. */
  at: number;
}
