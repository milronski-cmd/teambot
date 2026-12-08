import type { AgentRegistry, Budget, BudgetService, EventBus, Usage } from "@teambot/contracts";
import type { Db } from "@teambot/store";

export interface BudgetServiceDeps {
  db: Db;
  /** Source of agent and team budgets (AgentDefinition.budget, Team.budget). Without it only `global` applies. */
  agents?: Pick<AgentRegistry, "get" | "teams">;
  events?: EventBus;
  /** Installation-wide ceiling across all agents. */
  global?: Budget | (() => Budget | undefined);
  now?: () => Date;
}

export type BudgetScope = { agentId?: string; teamId?: string; period: "day" | "month" };

export interface SecurityBudgetService extends BudgetService {
  /** USD and tokens (input + output) spent in the scope. */
  usage(scope: BudgetScope): { usd: number; tokens: number };
  /** Every limit that blocks the agent right now (empty when allowed). */
  blockers(agentId: string, estimateUsd?: number): BudgetBlocker[];
}

export interface BudgetBlocker {
  scope: string;
  unit: "usd" | "tokens";
  limit: number;
  spent: number;
}

const MIGRATIONS = [
  `CREATE TABLE security_usage (
     id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, agent_id TEXT NOT NULL, team_id TEXT, run_id TEXT,
     input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cached_tokens INTEGER NOT NULL, cost_usd REAL NOT NULL);
   CREATE INDEX security_usage_agent ON security_usage(agent_id, at);
   CREATE INDEX security_usage_team ON security_usage(team_id, at);
   CREATE INDEX security_usage_at ON security_usage(at);`,
];

/** Periods follow the machine's local calendar (a "day" is the user's day, not UTC). */
export function periodStart(period: "day" | "month", now: Date): Date {
  return period === "day"
    ? new Date(now.getFullYear(), now.getMonth(), now.getDate())
    : new Date(now.getFullYear(), now.getMonth(), 1);
}

const nonNegative = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

/**
 * Spend per agent / team / installation, per local day and month, in USD and tokens.
 * allow() returns false once a limit is reached so callers pause instead of continuing silently.
 */
export function createBudgetService(deps: BudgetServiceDeps): SecurityBudgetService {
  const { db } = deps;
  const now = deps.now ?? (() => new Date());
  db.migrate("security.budget", MIGRATIONS);
  const announced = new Set<string>();

  const usage = (scope: BudgetScope): { usd: number; tokens: number } => {
    const from = periodStart(scope.period, now()).toISOString();
    const where = ["at >= ?"];
    const params: (string | number)[] = [from];
    if (scope.agentId) { where.push("agent_id = ?"); params.push(scope.agentId); }
    if (scope.teamId) { where.push("team_id = ?"); params.push(scope.teamId); }
    const row = db.get<{ usd: number | null; tokens: number | null }>(
      `SELECT SUM(cost_usd) AS usd, SUM(input_tokens + output_tokens) AS tokens FROM security_usage WHERE ${where.join(" AND ")}`,
      params,
    );
    return { usd: row?.usd ?? 0, tokens: row?.tokens ?? 0 };
  };

  const budgetsFor = (agentId: string): { label: string; scope: Omit<BudgetScope, "period">; budget: Budget }[] => {
    const out: { label: string; scope: Omit<BudgetScope, "period">; budget: Budget }[] = [];
    const agent = deps.agents?.get(agentId);
    if (agent) out.push({ label: `agent:${agentId}`, scope: { agentId }, budget: agent.budget ?? {} });
    const teamId = agent?.teamId;
    const team = teamId ? deps.agents?.teams().find((t) => t.id === teamId) : undefined;
    if (team) out.push({ label: `team:${team.id}`, scope: { teamId: team.id }, budget: team.budget ?? {} });
    const global = typeof deps.global === "function" ? deps.global() : deps.global;
    if (global) out.push({ label: "global", scope: {}, budget: global });
    return out;
  };

  const blockers = (agentId: string, estimateUsd = 0): BudgetBlocker[] => {
    const estimate = nonNegative(estimateUsd);
    const reached = (spent: number, limit: number, add: number): boolean => (add > 0 ? spent + add > limit : spent >= limit);
    const out: BudgetBlocker[] = [];
    for (const { label, scope, budget } of budgetsFor(agentId)) {
      const checks: [number | undefined, "day" | "month", "usd" | "tokens"][] = [
        [budget.usdPerDay, "day", "usd"],
        [budget.usdPerMonth, "month", "usd"],
        [budget.tokensPerDay, "day", "tokens"],
      ];
      for (const [limit, period, unit] of checks) {
        if (limit === undefined) continue;
        const spent = usage({ ...scope, period })[unit];
        if (reached(spent, limit, unit === "usd" ? estimate : 0)) out.push({ scope: `${label}:${period}`, unit, limit, spent });
      }
    }
    return out;
  };

  const announce = (agentId: string): void => {
    if (!deps.events) return;
    const day = periodStart("day", now()).toISOString();
    const month = periodStart("month", now()).toISOString();
    for (const key of announced) if (!key.endsWith(`@${day}`) && !key.endsWith(`@${month}`)) announced.delete(key);
    for (const b of blockers(agentId)) {
      if (b.unit !== "usd") continue;
      const key = `${b.scope}@${b.scope.endsWith(":day") ? day : month}`;
      if (announced.has(key)) continue;
      announced.add(key);
      deps.events.publish({ type: "budget.limit", agentId, data: { scope: b.scope, limitUsd: b.limit, spentUsd: b.spent } });
    }
  };

  return {
    record(agentId, u: Usage, runId) {
      const agent = deps.agents?.get(agentId);
      db.run(
        "INSERT INTO security_usage (at, agent_id, team_id, run_id, input_tokens, output_tokens, cached_tokens, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          now().toISOString(), agentId, agent?.teamId ?? null, runId ?? null,
          Math.round(nonNegative(u.inputTokens)), Math.round(nonNegative(u.outputTokens)), Math.round(nonNegative(u.cachedInputTokens)), nonNegative(u.costUsd),
        ],
      );
      announce(agentId);
    },
    allow(agentId, estimateUsd) {
      return blockers(agentId, estimateUsd).length === 0;
    },
    spent(scope) {
      return usage(scope).usd;
    },
    usage,
    blockers,
  };
}
