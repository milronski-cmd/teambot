import { systemClock, type AgentRegistry, type Budget, type BudgetService, type BudgetUsage, type Clock, type EventBus, type Usage } from "@teambot/contracts";
import type { Db } from "@teambot/store";

export interface BudgetServiceDeps {
  db: Db;
  /** Source of agent and team budgets (AgentDefinition.budget, Team.budget). Without it only `global` applies. */
  agents?: Pick<AgentRegistry, "get" | "teams">;
  events?: EventBus;
  /** Installation-wide ceiling across all agents. */
  global?: Budget | (() => Budget | undefined);
  now?: Clock;
}

export type BudgetScope = { agentId?: string; teamId?: string; period: "day" | "month" };

export interface SecurityBudgetService extends BudgetService {
  /** Every limit that blocks the agent right now (empty when allowed). */
  blockers(agentId: string, estimateUsd?: number): BudgetBlocker[];
  /** Deletes usage rows and limit announcements from before `beforeIso`. Returns how many rows went. */
  prune(beforeIso: string): number;
}

/** Same shape as the budget.limit event data. */
export interface BudgetBlocker {
  scope: string;
  unit: "usd" | "tokens" | "turns";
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
  `CREATE TABLE security_budget_announced (key TEXT PRIMARY KEY, period_start TEXT NOT NULL, at TEXT NOT NULL);`,
  `ALTER TABLE security_usage ADD COLUMN billing TEXT NOT NULL DEFAULT 'api';
   ALTER TABLE security_usage ADD COLUMN turns INTEGER NOT NULL DEFAULT 0;`,
];

/** Periods follow the machine's local calendar (a "day" is the user's day, not UTC). */
export function periodStart(period: "day" | "month", now: Date): Date {
  return period === "day"
    ? new Date(now.getFullYear(), now.getMonth(), now.getDate())
    : new Date(now.getFullYear(), now.getMonth(), 1);
}

/** Budget.tokensPerDay counts input + output without cache reads (inputTokens includes them, cachedInputTokens is that part). */
const COUNTED_TOKENS = "MAX(input_tokens - cached_tokens, 0) + output_tokens";

const nonNegative = (n: unknown): number => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0);

/**
 * Spend per agent / team / installation, per local day and month, in USD, tokens and agent CLI turns.
 * allow() returns false once a limit is reached so callers pause instead of continuing silently. Per-task limits
 * (Budget.usdPerTask) are the orchestrator's: it sums Task.usage.
 */
export function createBudgetService(deps: BudgetServiceDeps): SecurityBudgetService {
  const { db } = deps;
  const now = deps.now ?? systemClock;
  db.migrate("security.budget", MIGRATIONS);

  const usage = (scope: BudgetScope): BudgetUsage => {
    const from = periodStart(scope.period, now()).toISOString();
    const where = ["at >= ?"];
    const params: (string | number)[] = [from];
    if (scope.agentId) { where.push("agent_id = ?"); params.push(scope.agentId); }
    if (scope.teamId) { where.push("team_id = ?"); params.push(scope.teamId); }
    const row = db.get<{ usd: number | null; tokens: number | null; sub: number | null; turns: number | null }>(
      `SELECT SUM(cost_usd) AS usd, SUM(${COUNTED_TOKENS}) AS tokens,
         SUM(CASE WHEN billing = 'subscription' THEN ${COUNTED_TOKENS} ELSE 0 END) AS sub, SUM(turns) AS turns
       FROM security_usage WHERE ${where.join(" AND ")}`,
      params,
    );
    return { usd: row?.usd ?? 0, tokens: row?.tokens ?? 0, subscriptionTokens: row?.sub ?? 0, turns: row?.turns ?? 0 };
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
      const checks: [number | undefined, "day" | "month", BudgetBlocker["unit"]][] = [
        [budget.usdPerDay, "day", "usd"],
        [budget.usdPerMonth, "month", "usd"],
        [budget.tokensPerDay, "day", "tokens"],
        [budget.turnsPerDay, "day", "turns"],
      ];
      for (const [limit, period, unit] of checks) {
        if (limit === undefined) continue;
        const spent = usage({ ...scope, period })[unit];
        if (reached(spent, limit, unit === "usd" ? estimate : 0)) out.push({ scope: `${label}:${period}`, unit, limit, spent });
      }
    }
    return out;
  };

  /** One budget.limit per scope, unit and period, also across restarts. */
  const announce = (agentId: string): void => {
    if (!deps.events) return;
    const at = now();
    for (const b of blockers(agentId)) {
      const start = periodStart(b.scope.endsWith(":day") ? "day" : "month", at).toISOString();
      const key = `${b.scope}:${b.unit}@${start}`;
      const fresh = db.run(
        "INSERT INTO security_budget_announced (key, period_start, at) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING",
        [key, start, at.toISOString()],
      ).changes > 0;
      if (!fresh) continue;
      try {
        deps.events.publish({ type: "budget.limit", agentId, data: { scope: b.scope, unit: b.unit, limit: b.limit, spent: b.spent } });
      } catch (err) {
        console.error("[security] budget.limit publish failed", err);
      }
    }
  };

  return {
    record(agentId, u: Usage, runId, meta) {
      const agent = deps.agents?.get(agentId);
      db.run(
        `INSERT INTO security_usage (at, agent_id, team_id, run_id, input_tokens, output_tokens, cached_tokens, cost_usd, billing, turns)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          now().toISOString(), agentId, agent?.teamId ?? null, runId ?? null,
          Math.round(nonNegative(u.inputTokens)), Math.round(nonNegative(u.outputTokens)), Math.round(nonNegative(u.cachedInputTokens)), nonNegative(u.costUsd),
          meta?.billing === "subscription" ? "subscription" : "api", Math.round(nonNegative(meta?.turns)),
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
    prune(beforeIso) {
      return db.tx(() =>
        db.run("DELETE FROM security_usage WHERE at < ?", [beforeIso]).changes +
        db.run("DELETE FROM security_budget_announced WHERE period_start < ?", [beforeIso]).changes,
      );
    },
  };
}
