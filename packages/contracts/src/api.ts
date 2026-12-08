import { z } from "zod";
import { AgentDefinition, AgentStatus, Team } from "./agent.ts";
import { Id } from "./common.ts";
import { ChangeRecord } from "./change.ts";
import { Device, Message, Thread } from "./channel.ts";
import { Login } from "./computer.ts";
import { Decision, Proposal, Critique } from "./decision.ts";
import { Goal, KpiReading } from "./goal.ts";
import { KnowledgeItem, LearningProposal, Watcher } from "./knowledge.ts";
import { MemoryHit, MemoryItem, MemoryJournalEntry, MemorySearch } from "./memory.ts";
import { ProviderStatus } from "./provider.ts";
import { Routine } from "./routine.ts";
import { SkillMeta, SkillStats, SkillScanReport } from "./skills.ts";
import { Assignment, Run, Task } from "./task.ts";
import { Approval, AuditEntry } from "./tools.ts";

/**
 * HTTP API, served by apps/server under /api/v1. Shared by the dashboard, desktop app, iPhone app
 * and channels. Auth: loopback requests from the desktop shell carry a local session token;
 * phones use a device token from pairing (Authorization: Bearer <token>).
 * Live updates: GET /api/v1/events?since=<seq> (Server-Sent Events, each data line = TeamBotEvent).
 */
export const API_PREFIX = "/api/v1";

type Route = {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: z.ZodType;
  body?: z.ZodType;
  response: z.ZodType;
};

const r = <R extends Route>(route: R) => route;
const ok = z.object({ ok: z.literal(true) });

/** "Today" screen: what waits for you, goal progress, what agents do now, today's cost. */
export const TodaySummary = z.object({
  waitingForYou: z.array(Approval),
  questions: z.array(Message),
  goals: z.array(z.object({ goal: Goal, progress: z.number().min(0).max(1).optional() })),
  agents: z.array(z.object({ agent: AgentDefinition, status: AgentStatus })),
  costTodayUsd: z.number(),
  recentResults: z.array(Task),
  /** One line per quiet routine: "nothing to do". */
  quietLines: z.array(z.string()),
});
export type TodaySummary = z.infer<typeof TodaySummary>;

export const Settings = z.object({
  locale: z.enum(["nl", "en"]),
  theme: z.enum(["system", "light", "dark"]),
  providers: z.record(z.string(), z.object({ enabled: z.boolean(), baseUrl: z.string().optional(), hasKey: z.boolean() })),
  routing: z.record(z.string(), z.object({ primary: z.string(), fallback: z.array(z.string()) })),
  notifications: z.object({ phone: z.boolean(), quietHours: z.string().optional() }),
  pcAccessHotkey: z.string().default("Ctrl+Alt+Pause"),
});
export type Settings = z.infer<typeof Settings>;

export const Api = {
  health: r({ method: "GET", path: "/health", response: z.object({ ok: z.boolean(), version: z.string(), uptimeSec: z.number() }) }),
  today: r({ method: "GET", path: "/today", response: TodaySummary }),

  listAgents: r({ method: "GET", path: "/agents", response: z.array(z.object({ agent: AgentDefinition, status: AgentStatus })) }),
  getAgent: r({ method: "GET", path: "/agents/:id", response: AgentDefinition }),
  /** Create from a plain description ("describe what it should do"); returns a draft to review. */
  draftAgent: r({ method: "POST", path: "/agents/draft", body: z.object({ description: z.string() }), response: AgentDefinition }),
  saveAgent: r({ method: "PUT", path: "/agents/:id", body: AgentDefinition, response: AgentDefinition }),
  deleteAgent: r({ method: "DELETE", path: "/agents/:id", response: ok }),
  listTeams: r({ method: "GET", path: "/teams", response: z.array(Team) }),
  saveTeam: r({ method: "PUT", path: "/teams/:id", body: Team, response: Team }),
  templates: r({ method: "GET", path: "/templates", response: z.array(z.object({ slug: z.string(), name: z.string(), description: z.string() })) }),

  chat: r({ method: "POST", path: "/chat", body: z.object({ text: z.string(), agentId: Id.optional(), threadId: Id.optional() }), response: z.object({ run: Run, threadId: Id }) }),
  threads: r({ method: "GET", path: "/threads", query: z.object({ agentId: Id.optional() }), response: z.array(Thread) }),
  messages: r({ method: "GET", path: "/threads/:id/messages", response: z.array(Message) }),
  steer: r({ method: "POST", path: "/runs/:id/steer", body: z.object({ text: z.string() }), response: ok }),
  stopRun: r({ method: "POST", path: "/runs/:id/stop", response: ok }),
  getRun: r({ method: "GET", path: "/runs/:id", response: z.object({ run: Run, events: z.array(z.unknown()) }) }),

  submitTask: r({ method: "POST", path: "/tasks", body: Assignment, response: Task }),
  listTasks: r({ method: "GET", path: "/tasks", query: z.object({ agentId: Id.optional(), status: z.string().optional(), goalId: Id.optional() }), response: z.array(Task) }),
  getTask: r({ method: "GET", path: "/tasks/:id", response: z.object({ task: Task, runs: z.array(Run), subtasks: z.array(Task) }) }),
  taskAction: r({ method: "POST", path: "/tasks/:id/:action", body: z.object({}).optional(), response: Task }),

  listGoals: r({ method: "GET", path: "/goals", response: z.array(Goal) }),
  saveGoal: r({ method: "PUT", path: "/goals/:id", body: Goal, response: Goal }),
  goalReadings: r({ method: "GET", path: "/goals/:id/readings", response: z.array(KpiReading) }),

  approvals: r({ method: "GET", path: "/approvals", response: z.array(Approval) }),
  decide: r({ method: "POST", path: "/approvals/:id", body: z.object({ approve: z.boolean(), scope: z.enum(["once", "task", "always-for-agent"]).default("once") }), response: Approval }),
  decisions: r({ method: "GET", path: "/decisions", response: z.array(z.object({ decision: Decision, proposal: Proposal, critique: Critique })) }),
  changes: r({ method: "GET", path: "/changes", query: z.object({ resource: z.string().optional() }), response: z.array(ChangeRecord) }),

  memorySearch: r({ method: "POST", path: "/memory/search", body: MemorySearch, response: z.array(MemoryHit) }),
  memoryItem: r({ method: "GET", path: "/memory/items/:id", response: MemoryItem }),
  memorySave: r({ method: "PUT", path: "/memory/items/:id", body: MemoryItem, response: MemoryItem }),
  memoryForget: r({ method: "DELETE", path: "/memory/items/:id", response: ok }),
  memoryJournal: r({ method: "GET", path: "/memory/journal", response: z.array(MemoryJournalEntry) }),
  memoryUndo: r({ method: "POST", path: "/memory/journal/:id/undo", response: ok }),

  skills: r({ method: "GET", path: "/skills", response: z.array(z.object({ meta: SkillMeta, stats: SkillStats.optional() })) }),
  skill: r({ method: "GET", path: "/skills/:id", response: z.object({ meta: SkillMeta, body: z.string(), stats: SkillStats.optional() }) }),
  installSkill: r({ method: "POST", path: "/skills/install", body: z.object({ kind: z.enum(["github", "url", "file"]), ref: z.string() }), response: z.object({ meta: SkillMeta.optional(), scan: SkillScanReport }) }),
  skillAction: r({ method: "POST", path: "/skills/:id/:action", response: SkillMeta }),

  knowledge: r({ method: "GET", path: "/knowledge", query: z.object({ q: z.string().optional() }), response: z.array(KnowledgeItem) }),
  watchers: r({ method: "GET", path: "/knowledge/watchers", response: z.array(Watcher) }),
  saveWatcher: r({ method: "PUT", path: "/knowledge/watchers/:id", body: Watcher, response: Watcher }),
  learning: r({ method: "GET", path: "/learning", response: z.array(LearningProposal) }),
  learningAction: r({ method: "POST", path: "/learning/:id/:action", response: LearningProposal }),

  routines: r({ method: "GET", path: "/routines", response: z.array(Routine) }),
  saveRoutine: r({ method: "PUT", path: "/routines/:id", body: Routine, response: Routine }),
  deleteRoutine: r({ method: "DELETE", path: "/routines/:id", response: ok }),
  calendar: r({ method: "GET", path: "/routines/calendar", query: z.object({ from: z.string(), to: z.string() }), response: z.array(z.object({ routineId: Id, at: z.string() })) }),

  logins: r({ method: "GET", path: "/logins", response: z.array(Login) }),
  saveLogin: r({ method: "PUT", path: "/logins/:id", body: Login, response: Login }),
  loginStation: r({ method: "POST", path: "/logins/:id/station", response: z.object({ viewUrl: z.string() }) }),
  computers: r({ method: "GET", path: "/computers", response: z.array(z.unknown()) }),

  providers: r({ method: "GET", path: "/providers", response: z.array(ProviderStatus) }),
  setProviderKey: r({ method: "PUT", path: "/providers/:id/key", body: z.object({ key: z.string() }), response: ok }),
  settings: r({ method: "GET", path: "/settings", response: Settings }),
  saveSettings: r({ method: "PUT", path: "/settings", body: Settings, response: Settings }),
  audit: r({ method: "GET", path: "/audit", query: z.object({ from: z.coerce.number().optional() }), response: z.array(AuditEntry) }),

  pairingCode: r({ method: "POST", path: "/devices/pairing-code", response: z.object({ code: z.string(), expiresAt: z.string(), qrPayload: z.string() }) }),
  pair: r({ method: "POST", path: "/devices/pair", body: z.object({ code: z.string(), name: z.string(), platform: Device.shape.platform, pushToken: z.string().optional() }), response: z.object({ device: Device, token: z.string() }) }),
  devices: r({ method: "GET", path: "/devices", response: z.array(Device) }),
  revokeDevice: r({ method: "DELETE", path: "/devices/:id", response: ok }),
} as const;

export type ApiRoutes = typeof Api;
export type ApiResponse<K extends keyof ApiRoutes> = z.infer<ApiRoutes[K]["response"]>;
