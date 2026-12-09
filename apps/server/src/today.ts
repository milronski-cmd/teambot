import type { AgentDefinition, AgentStatus, Goal, Kpi, Message, Task, TodaySummary } from "@teambot/contracts";
import { chatQuestions } from "@teambot/orchestrator";
import type { AvailableServices } from "./services.ts";

/** Progress of one KPI from baseline to target, 0..1; undefined when it cannot be judged. */
export function kpiProgress(k: Kpi): number | undefined {
  if (k.current === undefined) return undefined;
  const clamp = (n: number) => Math.min(1, Math.max(0, n));
  if (k.direction === "down") {
    if (k.baseline === undefined) return k.current <= k.target ? 1 : undefined;
    if (k.baseline === k.target) return k.current <= k.target ? 1 : 0;
    return clamp((k.baseline - k.current) / (k.baseline - k.target));
  }
  const base = k.baseline ?? 0;
  if (base === k.target) return k.current >= k.target ? 1 : 0;
  return clamp((k.current - base) / (k.target - base));
}

/** Mean progress over the KPIs that have a reading. */
export function goalProgress(g: Goal): number | undefined {
  const ps = g.kpis.map(kpiProgress).filter((p): p is number => p !== undefined);
  return ps.length === 0 ? undefined : ps.reduce((a, b) => a + b, 0) / ps.length;
}

const withinDay = (iso: string, now: Date) => now.getTime() - Date.parse(iso) < 86_400_000;

/**
 * The "Today" screen. Only what needs the user or shows a result: finished tasks whose outcome was
 * "nothing-needed" are folded into quiet lines (last 24 hours, one per routine, or per agent and title for tasks
 * without a routine) instead of being listed as results.
 */
export function buildToday(s: AvailableServices, now: Date, maxResults = 10): TodaySummary {
  const agents = s.registry ? s.registry.list().map((agent) => ({ agent, status: s.registry!.status(agent.id) })) : [];
  const tasks = s.orchestrator?.listTasks({ status: ["done", "failed"] }) ?? [];
  const byRecent = (a: Task, b: Task) => b.updatedAt.localeCompare(a.updatedAt);
  const finished = [...tasks].sort(byRecent);
  const recentResults = finished.filter((t) => t.result?.outcome !== "nothing-needed").slice(0, maxResults);
  // A routine that runs hourly and finds nothing gets one line (its latest), not one per run.
  const quiet = new Map<string, string>();
  for (const t of finished) {
    if (t.result?.outcome !== "nothing-needed" || !withinDay(t.updatedAt, now)) continue;
    const key = t.routineId ? `routine\u0000${t.routineId}` : `${t.ownerAgentId}\u0000${t.title}`;
    if (!quiet.has(key)) quiet.set(key, `${t.title}: ${t.result.summary}`);
  }
  const quietLines = [...quiet.values()];

  return {
    waitingForYou: s.approvals?.pending() ?? [],
    questions: openQuestions(s, agents),
    goals: (s.orchestrator?.goals.list() ?? []).filter((g) => g.status === "active").map((goal) => ({ goal, progress: goalProgress(goal) })),
    agents,
    costTodayUsd: s.budget?.spent({ period: "day" }) ?? 0,
    ...(s.budget ? { usageToday: (({ tokens, subscriptionTokens, turns }) => ({ tokens, subscriptionTokens, turns }))(s.budget.usage({ period: "day" })) } : {}),
    recentResults,
    quietLines,
  };
}

/**
 * Questions that wait for the person, as the agent messages that asked them: every chat question still unanswered in
 * its thread (chatQuestions), and for an agent whose task waits for the user the latest agent message in that task's
 * thread (else in the agent's most recent thread). Newest first.
 */
function openQuestions(s: AvailableServices, agents: { agent: AgentDefinition; status: AgentStatus }[]): Message[] {
  const threads = s.threads;
  if (!threads) return [];
  const out = new Map<string, Message>();
  const newest = <T>(list: T[], at: (x: T) => string) => [...list].sort((a, b) => at(b).localeCompare(at(a)))[0];
  for (const { agent, status } of agents) {
    for (const run of chatQuestions(s.runtime, agent.id)) {
      const asked = newest(threads.messages(run.threadId as string).filter((m) => m.runId === run.id && m.role === "agent"), (m) => m.at);
      if (asked) out.set(asked.id, asked);
    }
    if (status.state !== "waiting-user" || status.currentRunId) continue;
    const taskThread = status.currentTaskId ? s.orchestrator?.getTask(status.currentTaskId)?.threadId : undefined;
    const threadId = taskThread ?? newest(threads.threads(agent.id), (x) => x.updatedAt)?.id;
    if (!threadId) continue;
    const last = newest(threads.messages(threadId), (m) => m.at);
    if (last && last.role === "agent") out.set(last.id, last);
  }
  return [...out.values()].sort((a, b) => b.at.localeCompare(a.at));
}
