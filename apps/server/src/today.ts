import type { Goal, Kpi, Message, Task, TodaySummary } from "@teambot/contracts";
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
    questions: openQuestions(s, agents.filter((a) => a.status.state === "waiting-user").map((a) => a.agent.id)),
    goals: (s.orchestrator?.goals.list() ?? []).filter((g) => g.status === "active").map((goal) => ({ goal, progress: goalProgress(goal) })),
    agents,
    costTodayUsd: s.budget?.spent({ period: "day" }) ?? 0,
    ...(s.budget ? { usageToday: (({ tokens, subscriptionTokens, turns }) => ({ tokens, subscriptionTokens, turns }))(s.budget.usage({ period: "day" })) } : {}),
    recentResults,
    quietLines,
  };
}

/** The latest agent message in the most recent thread of each agent that waits for the user. */
function openQuestions(s: AvailableServices, agentIds: string[]): Message[] {
  if (!s.threads) return [];
  const out: Message[] = [];
  for (const agentId of agentIds) {
    const thread = [...s.threads.threads(agentId)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (!thread) continue;
    const last = [...s.threads.messages(thread.id)].sort((a, b) => b.at.localeCompare(a.at))[0];
    if (last && last.role === "agent") out.push(last);
  }
  return out;
}
