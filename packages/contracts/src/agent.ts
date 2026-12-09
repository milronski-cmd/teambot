import { z } from "zod";
import { Budget, Id, Locale, Timestamp } from "./common.ts";
import { ModelChoice } from "./provider.ts";

/** 0 advise only · 1 prepare drafts, user executes · 2 act within limits · 3 fully autonomous, reports afterwards. */
export const AutonomyLevel = z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]);
export type AutonomyLevel = z.infer<typeof AutonomyLevel>;

export const PcAccess = z.enum(["none", "view", "operate-with-approval", "full"]);
export type PcAccess = z.infer<typeof PcAccess>;

export const PolicyDecision = z.enum(["always", "ask", "never"]);
export type PolicyDecision = z.infer<typeof PolicyDecision>;

/**
 * Kinds of action the policy is set on. "never" always wins.
 * "internal" = changes only TeamBot's own journaled state (memory, tasks, skill feedback, change proposals,
 * decisions, notifications to the user); it never touches the outside world. Autonomy levels 0 and 1 may still use it.
 */
export const ActionKind = z.enum([
  "read",
  "internal",
  "write",
  "publish",
  "spend-money",
  "message-people",
  "system-change",
]);
export type ActionKind = z.infer<typeof ActionKind>;

/** Policy for an action kind the agent's own policy does not mention. */
export const DEFAULT_POLICY: Readonly<Record<ActionKind, PolicyDecision>> = {
  read: "always",
  internal: "always",
  write: "ask",
  publish: "ask",
  "spend-money": "ask",
  "message-people": "ask",
  "system-change": "ask",
};

export const AgentAccess = z.object({
  /** Tool ids and MCP server ids ("mcp:<server>") the agent may use. "*" = all registered. */
  tools: z.array(z.string()).default([]),
  /** Login (vault entry) ids the agent may use. Agents never see secret values. */
  logins: z.array(Id).default([]),
  folders: z.array(z.string()).default([]),
  sitesAllowed: z.array(z.string()).default([]),
  sitesBlocked: z.array(z.string()).default([]),
  pc: PcAccess.default("none"),
  /** Who the agent may contact: colleagues (agent ids or "*"), the user, external people. */
  mayContact: z.object({
    agents: z.array(z.string()).default(["*"]),
    user: z.boolean().default(true),
    external: z.boolean().default(false),
  }).default({ agents: ["*"], user: true, external: false }),
  /** Missing kinds fall back to DEFAULT_POLICY (partial, so adding a kind never invalidates agent files). */
  policy: z.partialRecord(ActionKind, PolicyDecision).default({ ...DEFAULT_POLICY }),
});
export type AgentAccess = z.infer<typeof AgentAccess>;

/**
 * An agent is a definition file: agents/<slug>.agent.md with YAML front matter (these fields)
 * and a Markdown body (the instructions). Nothing in the platform is hard-coded for one user.
 */
export const AgentDefinition = z.object({
  id: Id,
  slug: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  role: z.string(),
  description: z.string().default(""),
  /** Markdown body of the definition file. */
  instructions: z.string().default(""),
  teamId: Id.optional(),
  /** The chief of staff has no reportsTo. Specialists report to their lead. */
  reportsTo: Id.optional(),
  isChiefOfStaff: z.boolean().default(false),
  /** "role:<ModelRole>" refs let routing pick the model (templates use "role:act"). */
  model: ModelChoice,
  /** Critic for the decision council: must be a different provider than model.primary. */
  criticModel: z.string().optional(),
  /** Small fixed skill set (5–15 skill ids); the router adds the top-3 relevant others per task. */
  skills: z.array(z.string()).default([]),
  access: AgentAccess.prefault({}),
  autonomy: AutonomyLevel.default(1),
  budget: Budget.default({}),
  language: Locale.default("nl"),
  avatar: z.string().optional(),
  color: z.string().optional(),
  enabled: z.boolean().default(true),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type AgentDefinition = z.infer<typeof AgentDefinition>;

export const TeamAccess = z.enum(["none", "view", "direct"]);

export const Team = z.object({
  id: Id,
  name: z.string(),
  description: z.string().default(""),
  leadAgentId: Id.optional(),
  budget: Budget.default({}),
  /** Access other teams have to this team: none / view / direct (give it work). */
  otherTeams: z.record(z.string(), TeamAccess).default({}),
  folder: z.string().optional(),
  createdAt: Timestamp,
});
export type Team = z.infer<typeof Team>;

/**
 * Live status of an agent. Computed on read from durable state, never kept only in memory: the engine's persisted
 * runs (AgentRuntime.list), the orchestrator's tasks and BudgetService (spentTodayUsd = spent({ agentId, period: "day" }),
 * over-budget = allow() is false). It therefore survives restarts. agent.status is published on every change.
 */
export const AgentStatus = z.object({
  agentId: Id,
  state: z.enum(["idle", "working", "waiting-approval", "waiting-user", "paused", "error", "over-budget"]),
  currentTaskId: Id.optional(),
  currentRunId: Id.optional(),
  detail: z.string().optional(),
  spentTodayUsd: z.number().default(0),
  /** Input + output tokens today without cache reads (BudgetService.usage), including an agent CLI's on a subscription. */
  tokensToday: z.number().optional(),
  /** Agent turns on an agent CLI today; one-shot side calls (classify, verify, memory, critic) are not turns. */
  turnsToday: z.number().optional(),
});
export type AgentStatus = z.infer<typeof AgentStatus>;
