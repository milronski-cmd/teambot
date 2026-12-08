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

const isToday = (iso: string | undefined, now: Date) => {
  if (!iso) return false;
  const d = new Date(iso);
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
};

/**
 * The "Today" screen. Only what needs the user or shows a result: finished tasks whose outcome was
 * "nothing-needed" are folded into one quiet line each instead of being listed as results.
 */
export function buildToday(s: AvailableServices, now = new Date(), maxResults = 10): TodaySummary {
  const agents = s.registry ? s.registry.list().map((agent) => ({ agent, status: s.registry!.status(agent.id) })) : [];
  const tasks = s.orchestrator?.listTasks({ status: ["done", "failed"] }) ?? [];
  const byRecent = (a: Task, b: Task) => b.updatedAt.localeCompare(a.updatedAt);
  const finished = [...tasks].sort(byRecent);
  const recentResults = finished.filter((t) => t.result?.outcome !== "nothing-needed").slice(0, maxResults);
  const quietLines = finished
    .filter((t) => t.result?.outcome === "nothing-needed" && isToday(t.updatedAt, now))
    .map((t) => `${t.title}: ${t.result!.summary}`);

  return {
    waitingForYou: s.approvals?.pending() ?? [],
    questions: openQuestions(s, agents.filter((a) => a.status.state === "waiting-user").map((a) => a.agent.id)),
    goals: (s.orchestrator?.goals.list() ?? []).filter((g) => g.status === "active").map((goal) => ({ goal, progress: goalProgress(goal) })),
    agents,
    costTodayUsd: s.budget?.spent({ period: "day" }) ?? 0,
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
