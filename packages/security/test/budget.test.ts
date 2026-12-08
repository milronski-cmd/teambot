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
    expect(limits[0]!.data).toMatchObject({ scope: `agent:${agent.id}:day`, limitUsd: 1 });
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
