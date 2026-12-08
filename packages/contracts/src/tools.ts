import { z } from "zod";
import { ActionKind } from "./agent.ts";
import { Id, Timestamp } from "./common.ts";

/**
 * Capability labels. The policy (Rule of Two) is enforced by the tool gate in the engine,
 * never by the prompt: a single call may not combine untrusted input, sensitive data and
 * an external effect without approval.
 */
export const Capability = z.enum([
  "reads-untrusted",
  "sensitive-data",
  "external-change",
  "costs-money",
  "messages-people",
  "system-change",
]);
export type Capability = z.infer<typeof Capability>;

export const ToolSource = z.union([
  z.literal("core"),
  z.string().regex(/^mcp:.+/),
  z.string().regex(/^agent-built:.+/),
]);

export const ToolDescriptor = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  /** JSON Schema of the input. */
  inputSchema: z.record(z.string(), z.unknown()),
  capabilities: z.array(Capability).default([]),
  action: ActionKind.default("read"),
  source: ToolSource.default("core"),
  /** Changes to the outside world must carry a ChangeProposal (see change.ts). */
  requiresChangeProposal: z.boolean().default(false),
  /** Vault login kind needed, e.g. "google-search-console". The gate injects it; the agent never sees it. */
  requiresLogin: z.string().optional(),
  /** Deferred tools are found through tool search instead of being offered up front. */
  deferred: z.boolean().default(false),
});
export type ToolDescriptor = z.infer<typeof ToolDescriptor>;

export const ToolCall = z.object({
  id: Id,
  runId: Id,
  agentId: Id,
  taskId: Id.optional(),
  toolId: z.string(),
  input: z.record(z.string(), z.unknown()),
  /** Present for tools with requiresChangeProposal. */
  changeProposalId: Id.optional(),
  at: Timestamp,
});
export type ToolCall = z.infer<typeof ToolCall>;

export const ToolResult = z.object({
  callId: Id,
  ok: z.boolean(),
  output: z.unknown().optional(),
  error: z.string().optional(),
  /** Set when the gate blocked or paused the call. */
  gate: z.enum(["allowed", "denied", "pending-approval", "over-budget", "cooldown", "missing-evidence"]).default("allowed"),
  durationMs: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().default(0),
});
export type ToolResult = z.infer<typeof ToolResult>;

export const ApprovalScope = z.enum(["once", "task", "always-for-agent"]);

export const Approval = z.object({
  id: Id,
  agentId: Id,
  runId: Id.optional(),
  taskId: Id.optional(),
  kind: z.enum(["tool-call", "decision", "new-agent", "new-tool", "skill-change", "spend", "login"]),
  title: z.string(),
  /** Plain-language explanation for the user, incl. why and the expected effect. */
  explanation: z.string(),
  payload: z.record(z.string(), z.unknown()).default({}),
  status: z.enum(["pending", "approved", "denied", "expired"]).default("pending"),
  scope: ApprovalScope.optional(),
  decidedVia: z.enum(["dashboard", "phone", "channel", "voice", "policy"]).optional(),
  createdAt: Timestamp,
  decidedAt: Timestamp.optional(),
});
export type Approval = z.infer<typeof Approval>;

/** Tamper-evident audit log entry: hash = sha256(prevHash + canonical JSON of the rest). */
export const AuditEntry = z.object({
  seq: z.number().int().nonnegative(),
  at: Timestamp,
  actor: z.string(),
  action: z.string(),
  subject: z.string().optional(),
  data: z.record(z.string(), z.unknown()).default({}),
  prevHash: z.string(),
  hash: z.string(),
});
export type AuditEntry = z.infer<typeof AuditEntry>;
