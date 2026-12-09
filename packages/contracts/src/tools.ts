import { z } from "zod";
import { ActionKind } from "./agent.ts";
import { Id, Timestamp, type Locale } from "./common.ts";
import type { ApprovalService, ToolCallContext, ToolGate, ToolHandler } from "./services.ts";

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
  /** Per-call time limit the gate applies (default 120 s). */
  timeoutMs: z.number().int().positive().optional(),
  /** Expected spend of one call; passed to BudgetService.allow before paid calls. */
  costEstimateUsd: z.number().nonnegative().optional(),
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
  /**
   * Set when the same call is submitted again after its approval was granted (see callWithApproval). The gate checks
   * that the approval is approved and belongs to this agent, tool and input, and then runs it without asking again.
   */
  approvalId: Id.optional(),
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
  /** Always set with gate "pending-approval": the approval to wait for. The gate never blocks on approvals itself. */
  approvalId: Id.optional(),
  /**
   * Set on a denial that repeats until the person acts: the agent's policy or access ("policy"), the person's own
   * refusal ("person") or a login that is missing ("login"). Retrying the same call in the same task is pointless.
   */
  blockedBy: z.enum(["policy", "person", "login"]).optional(),
  durationMs: z.number().int().nonnegative().default(0),
  costUsd: z.number().nonnegative().default(0),
});
export type ToolResult = z.infer<typeof ToolResult>;

/**
 * Thrown by a ToolHandler for an expected failure the model can act on (invalid input, not found, over a limit). The
 * gate turns it into ToolResult ok false with `message` as error and `output` (structured detail such as the current
 * entries or the closest matches) as output, so the run trace, the call record behind ToolContext.lookupCall (tool
 * evidence) and the model all see a failed call. Never return a failure as a normal output: it would count as done.
 */
export class ToolFailure extends Error {
  readonly output: unknown;
  constructor(message: string, output?: unknown) {
    super(message);
    this.name = "ToolFailure";
    this.output = output;
  }
}

/**
 * What one call of a tool will do, for the title of its approval card: a verb phrase in `locale` that completes
 * "{agent} wil …" / "{agent} wants to …", built from the call's input, such as "het bestand C:/site/robots.txt
 * schrijven" / "write the file C:/site/robots.txt". undefined when the input does not say enough; the gate then
 * writes a generic phrase (the action and the main input fields). Passed to ToolGate.register; see describeWith.
 */
export type ToolCallDescriber = (input: Record<string, unknown>, locale: Locale) => string | undefined;

/** Options of ToolGate.register. */
export interface ToolRegistration {
  /** The tool's own phrase for its approval cards (core tools, and MCP tools from their title). */
  describeCall?: ToolCallDescriber;
}

/** A tool as its package hands it to the composition root, which registers it in the ToolGate. */
export interface ToolEntry extends ToolRegistration {
  descriptor: ToolDescriptor;
  handler: ToolHandler;
}

/** A phrase per locale with {field} placeholders filled from the call's input. */
export type CallPhrase = Record<Locale, string>;

/**
 * One input value as approval-card text: one line, at most `max` characters; arrays are joined. undefined for
 * empty values and objects (a card is no place for JSON).
 */
export function callValue(value: unknown, max = 80): string | undefined {
  if (typeof value === "string") {
    const s = value.replace(/\s+/g, " ").trim();
    if (!s) return undefined;
    return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) {
    const parts = value.map((v) => callValue(v, max)).filter((v): v is string => v !== undefined);
    return parts.length ? callValue(parts.join(", "), max) : undefined;
  }
  return undefined;
}

/** Field names that hold a secret: never shown on a card or in a log (the audit log redacts them too). */
export const SECRET_FIELD = /pass(word|phrase)?|secret|token(?!s)|api[-_]?key|authorization|cookie|credential|private[-_]?key/i;

/** Input fields that say most about a call, in this order; the other fields follow in their own order. */
const KEY_FIELDS = ["url", "path", "file_path", "page", "resource", "title", "name", "subject", "to", "query", "text", "content", "command", "id"];

/**
 * The main input fields of a call as "field: value" (at most `max`, values shortened by callValue), for a tool
 * that does not describe its own calls. Fields in `skip` and secret fields (SECRET_FIELD) are left out.
 */
export function callFields(input: Record<string, unknown>, max = 3, skip: readonly string[] = []): string | undefined {
  const rest = Object.keys(input).filter((k) => !KEY_FIELDS.includes(k));
  const parts: string[] = [];
  for (const k of [...KEY_FIELDS.filter((k) => k in input), ...rest]) {
    if (skip.includes(k) || SECRET_FIELD.test(k)) continue;
    const v = callValue(input[k], 60);
    if (v !== undefined) parts.push(`${k}: ${v}`);
    if (parts.length === max) break;
  }
  return parts.length ? parts.join(", ") : undefined;
}

/**
 * A ToolCallDescriber from phrases: the first phrase whose {fields} all have a value in the input (callValue) is
 * used, so put the most specific one first.
 */
export function describeWith(...phrases: CallPhrase[]): ToolCallDescriber {
  return (input, locale) => {
    for (const phrase of phrases) {
      let complete = true;
      const text = phrase[locale].replace(/\{(\w+)\}/g, (_, field: string) => {
        const v = callValue(input[field]);
        if (v === undefined) complete = false;
        return v ?? "";
      });
      if (complete) return text;
    }
    return undefined;
  };
}

export const ApprovalScope = z.enum(["once", "task", "always-for-agent"]);
export type ApprovalScope = z.infer<typeof ApprovalScope>;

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
  /**
   * For a call that carries out a change (ChangeRecord): the critic's verdict on whether the change is needed and its
   * reason, so the person decides knowing it. Optional; older clients ignore it.
   */
  critic: z.object({ necessity: z.enum(["needed", "questionable", "not-needed"]), reason: z.string().optional() }).optional(),
  status: z.enum(["pending", "approved", "denied", "expired"]).default("pending"),
  scope: ApprovalScope.optional(),
  decidedVia: z.enum(["dashboard", "phone", "channel", "voice", "policy"]).optional(),
  createdAt: Timestamp,
  /** Every approval has a TTL (default 24 h); after it the status becomes "expired", which counts as a denial. */
  expiresAt: Timestamp.optional(),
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

/** A gated call as the gate recorded it; handlers look calls up to verify tool evidence (ToolContext.lookupCall). */
export interface RecordedCall {
  id: string;
  toolId: string;
  runId: string;
  taskId?: string;
  at: string;
  ok: boolean;
}

/**
 * Platform tools: fixed ids, one owning package each (it exports the descriptor + handler; the composition root
 * registers them in the ToolGate). Tools that touch only TeamBot's own state use action "internal".
 * base = always offered by ToolGate.toolsFor, whatever access.tools says (still gated, audited and subject to the
 * never-list). Other tool ids follow naming rules per owner: computer "browser_*", "computer_*", "shell";
 * MCP "mcp:<server>:<tool>"; agent-built "agent-built:<agentId>:<tool>". The engine's tool_search, tool_describe
 * and tool_call bridge reaches deferred tools; it is not registered in the gate (tool_call goes through it).
 */
export type PlatformToolOwner = "engine" | "skills" | "memory" | "council" | "orchestrator" | "knowledge" | "gateway";

export const PLATFORM_TOOLS = {
  task_report: { owner: "engine", action: "internal", base: true },
  ask_user: { owner: "engine", action: "internal", base: true },
  skill_load: { owner: "skills", action: "read", base: true },
  skill_read: { owner: "skills", action: "read", base: true },
  skill_feedback: { owner: "skills", action: "internal", base: true },
  memory: { owner: "memory", action: "internal", base: true },
  memory_search: { owner: "memory", action: "read", base: true },
  memory_save: { owner: "memory", action: "internal", base: true },
  memory_source: { owner: "memory", action: "read", base: true },
  change_propose: { owner: "council", action: "internal", base: true },
  change_evaluate: { owner: "council", action: "internal", base: true },
  council_deliberate: { owner: "council", action: "internal", base: true },
  task_create: { owner: "orchestrator", action: "internal", base: false },
  task_status: { owner: "orchestrator", action: "read", base: true },
  resource_claim: { owner: "orchestrator", action: "internal", base: true },
  kpi_record: { owner: "orchestrator", action: "internal", base: true },
  knowledge_search: { owner: "knowledge", action: "read", base: true },
  notify: { owner: "gateway", action: "internal", base: true },
} as const satisfies Record<string, { owner: PlatformToolOwner; action: ActionKind; base: boolean }>;
export type PlatformToolId = keyof typeof PLATFORM_TOOLS;

export const ENGINE_BRIDGE_TOOLS = ["tool_search", "tool_describe", "tool_call"] as const;

/** Platform tools that belong to task work (a change, a deliberation, a claim, a report) and are not offered in a chat. */
export const TASK_ONLY_TOOLS = ["change_propose", "change_evaluate", "council_deliberate", "resource_claim", "task_report"] as const;

const CHANGING_CAPABILITIES: ReadonlySet<Capability> = new Set(["external-change", "costs-money", "messages-people", "system-change"]);

/**
 * Chat scope. A run without a task (a chat turn) answers, asks, looks things up and creates or steers tasks. Work that
 * changes anything outside TeamBot goes through a task (task_create), so it has exactly one owner, verification and
 * evidence. In a chat only tools that read or touch TeamBot's own state are available: the engine and TeamBot's MCP
 * server offer nothing else there, and the ToolGate refuses anything else for a call with ToolCallContext.chat.
 */
export function allowedInChat(tool: Pick<ToolDescriptor, "id" | "action" | "capabilities" | "requiresChangeProposal">): boolean {
  if (tool.requiresChangeProposal) return false;
  if (tool.action !== "read" && tool.action !== "internal") return false;
  if (tool.capabilities.some((c) => CHANGING_CAPABILITIES.has(c))) return false;
  return !(TASK_ONLY_TOOLS as readonly string[]).includes(tool.id);
}

/** The gate's refusal for a chat call of a tool that is only for tasks (the model reads it). */
export const CHAT_SCOPE_ERROR = "not available in a chat: this changes something outside TeamBot, so it is task work. Create a task with task_create (one owner, verification, evidence) and let it do this.";

/** Tool-input field the engine adds to requiresChangeProposal tools; it moves to ToolCall.changeProposalId. */
export const CHANGE_PROPOSAL_FIELD = "changeProposalId";

/**
 * The approval convention for every caller of ToolGate.call (the engine's native loop and the MCP server that
 * serves CLI agents): call; on "pending-approval" wait for the person's decision; when approved, submit the same
 * call again with approvalId; otherwise return a denial. Stopping the run (ctx.signal) aborts the wait.
 */
export async function callWithApproval(
  gate: Pick<ToolGate, "call">,
  approvals: Pick<ApprovalService, "waitFor">,
  call: ToolCall,
  ctx: ToolCallContext,
): Promise<ToolResult> {
  const first = await gate.call(call, ctx);
  if (first.gate !== "pending-approval" || !first.approvalId) return first;
  const decided = await approvals.waitFor(first.approvalId, ctx.signal);
  if (decided.status !== "approved") {
    return {
      callId: call.id,
      ok: false,
      error: `not approved (${decided.status})`,
      gate: "denied",
      ...(decided.status === "denied" ? { blockedBy: "person" as const } : {}),
      approvalId: decided.id,
      durationMs: first.durationMs,
      costUsd: 0,
    };
  }
  return gate.call({ ...call, approvalId: decided.id }, ctx);
}
