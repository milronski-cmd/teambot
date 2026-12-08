import { z } from "zod";
import { Id, Timestamp, Usage } from "./common.ts";
import { AgentStatus, AgentDefinition } from "./agent.ts";
import { Task, Run } from "./task.ts";
import { Approval, ToolCall, ToolResult } from "./tools.ts";
import { Proposal, Critique, Decision } from "./decision.ts";
import { ChangeRecord } from "./change.ts";
import { Message } from "./channel.ts";

/**
 * One live event stream for everything (dashboard, phone, channels, evals).
 * Events are appended to a durable log with a monotonically increasing seq; clients resume with ?since=seq.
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
  ev("agent.status", AgentStatus),
  ev("task.created", Task),
  ev("task.updated", Task),
  ev("run.started", Run),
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
  ev("memory.written", z.object({ itemId: Id, op: z.string(), kind: z.string() })),
  ev("skill.feedback", z.object({ skillId: z.string(), verdict: z.string(), reason: z.string() })),
  ev("routine.fired", z.object({ routineId: Id, jobId: Id })),
  ev("budget.limit", z.object({ scope: z.string(), limitUsd: z.number(), spentUsd: z.number() })),
  ev("login.status", z.object({ loginId: Id, status: z.string() })),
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
