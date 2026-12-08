import { z } from "zod";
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
  /** Live view (noVNC / screencast) URL for watch & take over. */
  viewUrl: z.string().optional(),
  startedAt: Timestamp,
});
export type ComputerSession = z.infer<typeof ComputerSession>;

/**
 * Login vault entry. Secret material is stored encrypted outside this record; agents never see it.
 * Google services always use OAuth/API, never browser cookies.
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
  lastCheckedAt: Timestamp.optional(),
  createdAt: Timestamp,
});
export type Login = z.infer<typeof Login>;

export const HostControl = z.object({
  agentId: Id.optional(),
  state: z.enum(["free", "in-use", "waiting-for-idle"]),
  since: Timestamp.optional(),
});
