import type { QueryClient } from "@tanstack/react-query";
import type {
  AgentStatus,
  ComputerSession,
  HostControl,
  McpServerConfig,
  McpServerStatus,
  Message,
  TeamBotEvent,
  TeamBotEventType,
  TodaySummary,
} from "@teambot/contracts";
import type { ApiKey } from "../api/client.ts";
import type { LiveEvents } from "./events.ts";
import type { LiveReplies } from "./live-replies.ts";

/** Which cached API reads an event makes stale. Streaming deltas invalidate nothing. */
export const INVALIDATES: Partial<Record<TeamBotEventType, ApiKey[]>> = {
  "agent.updated": ["listAgents", "getAgent", "today"],
  "agent.removed": ["listAgents", "getAgent", "today", "listTeams"],
  "agent.status": ["today"],
  "task.created": ["listTasks", "today"],
  "task.updated": ["listTasks", "getTask", "today"],
  "goal.updated": ["listGoals", "goalReadings", "today"],
  "run.started": ["getTask", "getRun", "listRuns"],
  "run.updated": ["getTask", "getRun", "listRuns"],
  "run.finished": ["getTask", "getRun", "listRuns", "listTasks", "today"],
  "run.tool.call": ["getRun"],
  "run.tool.result": ["getRun"],
  "run.skill.loaded": ["getRun"],
  "message.created": ["threads", "today"],
  "approval.requested": ["approvals", "today"],
  "approval.resolved": ["approvals", "today"],
  "decision.proposed": ["decisions"],
  "decision.critiqued": ["decisions"],
  "decision.decided": ["decisions", "approvals"],
  "change.recorded": ["changes", "changeStats"],
  "change.measured": ["changes", "changeStats"],
  "memory.written": ["memorySearch", "memoryJournal", "memoryItem", "memoryHistory"],
  "skill.feedback": ["skills", "skill"],
  "skill.version": ["skills", "skill", "learning"],
  "knowledge.added": ["knowledge"],
  "routine.fired": ["routines", "calendar", "jobs", "today"],
  "job.updated": ["jobs", "routines", "today"],
  "budget.limit": ["today"],
  "login.status": ["logins"],
  "login.station": ["logins"],
  "computer.session": ["computers"],
  "host.control": ["host"],
  "mcp.status": ["mcpServers"],
  "pairing.changed": ["devices", "channelSenders"],
};

export type LiveNotice =
  | { kind: "notification"; title: string; body: string; urgent: boolean; link?: string }
  | { kind: "system"; message: string; level: "warn" | "error" }
  | { kind: "budget"; scope: string; unit: "usd" | "tokens" | "turns"; limit: number; spent: number };

type AgentRow = { agent: { id: string }; status: AgentStatus };

/**
 * Keeps TanStack Query caches in step with the event stream: patches what can be patched in place (agent status,
 * removed agents, new messages, host control, computer sessions, MCP status), invalidates the rest in small batches,
 * feeds streamed reply text to LiveReplies, and refetches reads that may have missed events (see ResyncReason).
 */
export function connectLive(deps: {
  events: LiveEvents;
  queryClient: QueryClient;
  replies: LiveReplies;
  notify?: (n: LiveNotice) => void;
  batchMs?: number;
}): () => void {
  const { events, queryClient: qc, replies } = deps;
  const stale = new Set<ApiKey>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const flush = () => {
    timer = undefined;
    for (const key of stale) void qc.invalidateQueries({ queryKey: [key] });
    stale.clear();
  };
  const mark = (keys: ApiKey[] | undefined) => {
    if (!keys?.length) return;
    for (const k of keys) stale.add(k);
    timer ??= setTimeout(flush, deps.batchMs ?? 120);
  };

  const patchStatus = (status: AgentStatus) => {
    qc.setQueriesData<AgentRow[]>({ queryKey: ["listAgents"] }, (old) => old?.map((x) => (x.agent.id === status.agentId ? { ...x, status } : x)));
    qc.setQueriesData<TodaySummary>({ queryKey: ["today"] }, (old) =>
      old ? { ...old, agents: old.agents.map((x) => (x.agent.id === status.agentId ? { ...x, status } : x)) } : old,
    );
  };

  const dropAgent = (agentId: string) => {
    qc.setQueriesData<AgentRow[]>({ queryKey: ["listAgents"] }, (old) => old?.filter((x) => x.agent.id !== agentId));
    qc.setQueriesData<TodaySummary>({ queryKey: ["today"] }, (old) => (old ? { ...old, agents: old.agents.filter((x) => x.agent.id !== agentId) } : old));
  };

  const appendMessage = (m: Message) => {
    qc.setQueriesData<Message[]>({ queryKey: ["messages", { id: m.threadId }] }, (old) => (old && !old.some((x) => x.id === m.id) ? [...old, m] : old));
  };

  const putSession = (s: ComputerSession) => {
    qc.setQueriesData<ComputerSession[]>({ queryKey: ["computers"] }, (old) =>
      old ? (old.some((x) => x.agentId === s.agentId) ? old.map((x) => (x.agentId === s.agentId ? s : x)) : [...old, s]) : old,
    );
  };

  const putMcpStatus = (status: McpServerStatus) => {
    qc.setQueriesData<{ config: McpServerConfig; status: McpServerStatus }[]>({ queryKey: ["mcpServers"] }, (old) =>
      old?.map((x) => (x.config.id === status.id ? { ...x, status } : x)),
    );
  };

  const onEvent = (e: TeamBotEvent) => {
    if (e.type === "agent.status") patchStatus(e.data);
    if (e.type === "agent.removed") dropAgent(e.data.agentId);
    if (e.type === "message.created") appendMessage(e.data);
    if (e.type === "host.control") qc.setQueriesData<HostControl>({ queryKey: ["host"] }, () => e.data);
    if (e.type === "computer.session") putSession(e.data);
    if (e.type === "mcp.status") putMcpStatus(e.data);
    replies.note(e);
    mark(INVALIDATES[e.type]);
    if (e.type === "notification" && (e.data.reason === "needs-you" || e.data.reason === "important-change")) {
      const n: LiveNotice = { kind: "notification", title: e.data.title, body: e.data.body, urgent: e.data.priority === "urgent" };
      if (e.data.link) n.link = e.data.link;
      deps.notify?.(n);
    }
    if (e.type === "system" && e.data.level !== "info") deps.notify?.({ kind: "system", message: e.data.message, level: e.data.level });
    if (e.type === "budget.limit") deps.notify?.({ kind: "budget", ...e.data });
  };

  const offEvents = events.subscribe(onEvent);
  const offResync = events.onResync((reason) => {
    if (reason === "reconnected") replies.gap();
    void qc.invalidateQueries();
  });
  return () => {
    offEvents();
    offResync();
    if (timer) clearTimeout(timer);
  };
}
