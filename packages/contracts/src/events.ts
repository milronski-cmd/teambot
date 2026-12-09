import { z } from "zod";
import { Id, Timestamp, Usage } from "./common.ts";
import { AgentStatus, AgentDefinition } from "./agent.ts";
import { Task, Run } from "./task.ts";
import { Approval, ToolCall, ToolResult } from "./tools.ts";
import { Proposal, Critique, Decision } from "./decision.ts";
import { ChangeRecord } from "./change.ts";
import { Message } from "./channel.ts";
import { ComputerSession, HostControl, LoginStationState } from "./computer.ts";
import { Goal } from "./goal.ts";
import { Job } from "./routine.ts";
import { SkillVersionState } from "./skills.ts";
import { McpServerStatus } from "./mcp.ts";

/**
 * One live event stream for everything (dashboard, phone, channels, evals).
 * Events are appended to a durable log with a monotonically increasing seq; clients resume with ?since=seq.
 * run.text and run.reasoning are delivered live only (never persisted, never replayed).
 *
 * Who publishes what (one publisher per event):
 *  - run.tool.call / run.tool.result: the ToolGate, for every gated call (native loop and MCP alike); a call that
 *    waited for approval has a first result with gate "pending-approval" and, after the re-submit, a final one with
 *    the same callId. The engine publishes them only for CLI-native tools reported by drivers (not "mcp:teambot:*").
 *  - run.* (others), agent.status: engine (run.updated on every status change and per-step usage snapshot) and
 *    orchestrator (agent.status).
 *  - run.skill.loaded: SkillService.load (with runId and agentId).
 *  - change.recorded (create and status changes) / change.measured (after evaluate): ChangeLedger, also for rejected.
 *  - decision.*: DecisionCouncil. approval.*: ApprovalService. task.*, goal.updated: orchestrator.
 *  - notification: Notifier only. It turns approval.requested into needs-you alerts itself; nobody else notifies
 *    for approvals.
 */
const base = {
  id: Id,
  seq: z.number().int().nonnegative(),
  at: Timestamp,
  agentId: Id.optional(),
  taskId: Id.optional(),
  runId: Id.optional(),
};

const ev = <T extends string, D extends z.ZodType>(type: T, data: D) =>
  z.object({ ...base, type: z.literal(type), data });

export const TeamBotEvent = z.discriminatedUnion("type", [
  ev("agent.updated", AgentDefinition),
  ev("agent.removed", z.object({ agentId: Id })),
  ev("agent.status", AgentStatus),
  ev("task.created", Task),
  ev("task.updated", Task),
  ev("goal.updated", Goal),
  ev("run.started", Run),
  ev("run.updated", Run),
  ev("run.text", z.object({ delta: z.string(), messageId: Id })),
  ev("run.reasoning", z.object({ delta: z.string() })),
  ev("run.tool.call", ToolCall),
  ev("run.tool.result", ToolResult),
  ev("run.skill.loaded", z.object({ skillId: z.string(), version: z.string() })),
  ev("run.finished", Run),
  ev("run.usage", Usage),
  ev("message.created", Message),
  ev("approval.requested", Approval),
  ev("approval.resolved", Approval),
  ev("decision.proposed", Proposal),
  ev("decision.critiqued", Critique),
  ev("decision.decided", Decision),
  ev("change.recorded", ChangeRecord),
  ev("change.measured", ChangeRecord),
  ev("memory.written", z.object({ itemId: Id, op: z.string(), kind: z.string() })),
  ev("skill.feedback", z.object({ skillId: z.string(), verdict: z.string(), reason: z.string() })),
  ev("skill.version", z.object({ skillId: z.string(), version: z.string(), state: SkillVersionState, reason: z.string().optional() })),
  ev("knowledge.added", z.object({ itemId: Id, watcherId: Id.optional(), agentIds: z.array(Id).default([]) })),
  ev("routine.fired", z.object({ routineId: Id, jobId: Id })),
  ev("job.updated", Job),
  ev("budget.limit", z.object({ scope: z.string(), unit: z.enum(["usd", "tokens", "turns"]), limit: z.number(), spent: z.number() })),
  ev("login.status", z.object({ loginId: Id, status: z.string() })),
  ev("login.station", z.object({ loginId: Id, state: LoginStationState, viewUrl: z.string().optional(), status: z.string().optional() })),
  ev("computer.session", ComputerSession),
  ev("host.control", HostControl),
  ev("mcp.status", McpServerStatus),
  ev("pairing.changed", z.object({
    purpose: z.enum(["device", "channel-sender"]),
    id: z.string(),
    label: z.string().optional(),
    state: z.enum(["paired", "revoked"]),
  })),
  ev("notification", z.object({
    title: z.string(),
    body: z.string(),
    priority: z.enum(["low", "normal", "high", "urgent"]),
    /** Only "needs-you" and "important-change" notifications are pushed; the rest go to the daily summary. */
    reason: z.enum(["needs-you", "important-change", "summary", "info"]),
    link: z.string().optional(),
  })),
  ev("system", z.object({ level: z.enum(["info", "warn", "error"]), message: z.string() })),
]);
export type TeamBotEvent = z.infer<typeof TeamBotEvent>;
export type TeamBotEventType = TeamBotEvent["type"];
export type EventOf<T extends TeamBotEventType> = Extract<TeamBotEvent, { type: T }>;
/** What a producer hands to the bus; the bus assigns id, seq and at. */
export type NewEvent<T extends TeamBotEventType = TeamBotEventType> = T extends TeamBotEventType
  ? Omit<EventOf<T>, "id" | "seq" | "at">
  : never;

/** Event types never persisted or replayed. */
export const LIVE_ONLY_EVENTS: readonly TeamBotEventType[] = ["run.text", "run.reasoning"];
