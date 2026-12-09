import { describe, expect, it } from "vitest";
import { Team, nowIso, type AgentDefinition, type AgentRegistry } from "@teambot/contracts";
import { createBudgetService } from "../src/index.ts";
import { makeAgent, makeBus } from "./helpers.ts";

const usage = (costUsd: number, tokens = 0) => ({ inputTokens: tokens, outputTokens: 0, cachedInputTokens: 0, costUsd });

function registry(agents: AgentDefinition[], teams: Team[] = []): Pick<AgentRegistry, "get" | "teams"> {
  return { get: (id) => agents.find((a) => a.id === id), teams: () => teams };
}

describe("budget service", () => {
  it("allows everything when no budget is set", () => {
    const { db } = makeBus();
    const budget = createBudgetService({ db });
    budget.record("agt_x", usage(1000), "run_1");
    expect(budget.allow("agt_x")).toBe(true);
    expect(budget.spent({ agentId: "agt_x", period: "day" })).toBe(1000);
  });

  it("refuses once the agent's daily USD limit is reached and announces it once", () => {
    const { db, bus, seen } = makeBus();
    const agent = makeAgent({ budget: { usdPerDay: 1 } });
    const budget = createBudgetService({ db, events: bus, agents: registry([agent]) });
    budget.record(agent.id, usage(0.6));
    expect(budget.allow(agent.id)).toBe(true);
    expect(budget.allow(agent.id, 0.5)).toBe(false);
    budget.record(agent.id, usage(0.5));
    expect(budget.allow(agent.id)).toBe(false);
    budget.record(agent.id, usage(0.1));
    const limits = seen.filter((e) => e.type === "budget.limit");
    expect(limits).toHaveLength(1);
    expect(limits[0]!.data).toEqual({ scope: `agent:${agent.id}:day`, unit: "usd", limit: 1, spent: 1.1 });
  });

  it("counts team spend and token limits", () => {
    const { db } = makeBus();
    const team = Team.parse({ id: "tem_seo", name: "SEO", budget: { usdPerMonth: 10 }, createdAt: nowIso() });
    const a = makeAgent({ id: "agt_a", teamId: team.id, budget: { tokensPerDay: 1000 } });
    const b = makeAgent({ id: "agt_b", slug: "b", teamId: team.id });
    const budget = createBudgetService({ db, agents: registry([a, b], [team]) });
    budget.record(a.id, usage(4, 900));
    expect(budget.allow(a.id)).toBe(true);
    budget.record(a.id, usage(0, 100));
    expect(budget.allow(a.id)).toBe(false);
    expect(budget.blockers(a.id)[0]).toMatchObject({ unit: "tokens", limit: 1000 });
    budget.record(b.id, usage(6));
    expect(budget.allow(b.id)).toBe(false);
    expect(budget.spent({ teamId: team.id, period: "month" })).toBe(10);
  });

  it("records subscription tokens and CLI turns, shows them in usage and limits a CLI agent by turns or tokens", () => {
    const { db, bus, seen } = makeBus();
    const cli = makeAgent({ id: "agt_cli", budget: { turnsPerDay: 2 } });
    const heavy = makeAgent({ id: "agt_heavy", slug: "heavy", budget: { tokensPerDay: 50_000 } });
    const budget = createBudgetService({ db, events: bus, agents: registry([cli, heavy]) });
    budget.record(cli.id, usage(0, 40_000), "run_1", { billing: "subscription" });
    budget.record(cli.id, usage(0), "run_1", { billing: "subscription", turns: 1 });
    budget.record(cli.id, usage(0.02, 1_000), "run_2");
    expect(budget.usage({ agentId: cli.id, period: "day" })).toEqual({ usd: 0.02, tokens: 41_000, subscriptionTokens: 40_000, turns: 1 });
    expect(budget.allow(cli.id)).toBe(true);
    budget.record(cli.id, usage(0), "run_3", { billing: "subscription", turns: 1 });
    expect(budget.allow(cli.id)).toBe(false);
    expect(seen.filter((e) => e.type === "budget.limit").map((e) => e.data)).toEqual([{ scope: `agent:${cli.id}:day`, unit: "turns", limit: 2, spent: 2 }]);
    budget.record(heavy.id, usage(0, 60_000), "run_4", { billing: "subscription" });
    expect(budget.spent({ agentId: heavy.id, period: "day" })).toBe(0);
    expect(budget.allow(heavy.id)).toBe(false);
    expect(budget.usage({ period: "day" })).toMatchObject({ tokens: 101_000, subscriptionTokens: 100_000, turns: 2 });
  });

  it("does not count cache reads as tokens, so a tokens-per-day limit means new input and output (Budget contract)", () => {
    const { db } = makeBus();
    const cli = makeAgent({ id: "agt_cli", budget: { tokensPerDay: 50_000 } });
    const budget = createBudgetService({ db, agents: registry([cli]) });
    // A Claude Code turn as the driver reports it: inputTokens includes the 140k read back from the cache.
    budget.record(cli.id, { inputTokens: 150_000, outputTokens: 2_000, cachedInputTokens: 140_000, costUsd: 0 }, "run_1", { billing: "subscription", turns: 1 });
    budget.record(cli.id, { inputTokens: 1_000, outputTokens: 0, cachedInputTokens: 5_000, costUsd: 0 }, "run_2", { billing: "subscription" });
    expect(budget.usage({ agentId: cli.id, period: "day" })).toEqual({ usd: 0, tokens: 12_000, subscriptionTokens: 12_000, turns: 1 });
    expect(budget.allow(cli.id)).toBe(true);
  });

  it("separates days and months on the local calendar", () => {
    const { db } = makeBus();
    let now = new Date(2026, 11, 8, 23, 30);
    const agent = makeAgent({ budget: { usdPerDay: 5 } });
    const budget = createBudgetService({ db, agents: registry([agent]), now: () => now });
    budget.record(agent.id, usage(5));
    expect(budget.allow(agent.id)).toBe(false);
    now = new Date(2026, 11, 9, 0, 10);
    expect(budget.allow(agent.id)).toBe(true);
    expect(budget.spent({ agentId: agent.id, period: "day" })).toBe(0);
    expect(budget.spent({ agentId: agent.id, period: "month" })).toBe(5);
    now = new Date(2027, 0, 1, 0, 1);
    expect(budget.spent({ agentId: agent.id, period: "month" })).toBe(0);
  });

  it("applies a global ceiling to every agent", () => {
    const { db } = makeBus();
    const budget = createBudgetService({ db, global: { usdPerDay: 2 } });
    budget.record("agt_a", usage(1));
    budget.record("agt_b", usage(1));
    expect(budget.allow("agt_c")).toBe(false);
    expect(budget.spent({ period: "day" })).toBe(2);
  });
});

describe("budget announcements", () => {
  it("announces a crossed daily limit again on the next day, once", () => {
    const { db, bus, seen } = makeBus();
    let now = new Date(2026, 11, 8, 12, 0);
    const agent = makeAgent({ budget: { usdPerDay: 1 } });
    const budget = createBudgetService({ db, events: bus, agents: registry([agent]), now: () => now });
    budget.record(agent.id, usage(2));
    budget.record(agent.id, usage(1));
    now = new Date(2026, 11, 9, 12, 0);
    budget.record(agent.id, usage(2));
    budget.record(agent.id, usage(1));
    expect(seen.filter((e) => e.type === "budget.limit")).toHaveLength(2);
  });
});

describe("budget v2", () => {
  it("announces token limits too, with scope, unit, limit and spent", () => {
    const { db, bus, seen } = makeBus();
    const agent = makeAgent({ budget: { tokensPerDay: 1000, usdPerDay: 5 } });
    const budget = createBudgetService({ db, events: bus, agents: registry([agent]) });
    budget.record(agent.id, usage(0.01, 1200));
    expect(seen.filter((e) => e.type === "budget.limit").map((e) => e.data)).toEqual([{ scope: `agent:${agent.id}:day`, unit: "tokens", limit: 1000, spent: 1200 }]);
  });

  it("announces once per scope and period, also after a restart", () => {
    const { db, bus, seen } = makeBus();
    const agent = makeAgent({ budget: { usdPerDay: 1 } });
    createBudgetService({ db, events: bus, agents: registry([agent]) }).record(agent.id, usage(2));
    createBudgetService({ db, events: bus, agents: registry([agent]) }).record(agent.id, usage(1));
    expect(seen.filter((e) => e.type === "budget.limit")).toHaveLength(1);
  });

  it("spent without agent or team counts every agent (Today's cost)", () => {
    const { db } = makeBus();
    const budget = createBudgetService({ db });
    budget.record("agt_a", usage(0.5));
    budget.record("agt_b", usage(0.25));
    expect(budget.spent({ period: "day" })).toBe(0.75);
    expect(budget.spent({ agentId: "agt_b", period: "day" })).toBe(0.25);
  });

  it("prune drops old usage rows but keeps the current month", () => {
    const { db } = makeBus();
    let now = new Date(2025, 10, 1, 12, 0);
    const budget = createBudgetService({ db, now: () => now });
    budget.record("agt_a", usage(3));
    now = new Date(2026, 11, 9, 12, 0);
    budget.record("agt_a", usage(1));
    expect(budget.prune(new Date(2025, 11, 9).toISOString())).toBe(1);
    expect(budget.spent({ period: "month" })).toBe(1);
    expect(budget.usage({ agentId: "agt_a", period: "day" })).toEqual({ usd: 1, tokens: 0, subscriptionTokens: 0, turns: 0 });
  });
});
