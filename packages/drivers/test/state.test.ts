import { describe, expect, it } from "vitest";
import { Db } from "@teambot/store";
import { claudeCostSnapshot, restoredCostBase, turnCostFromRunningTotal } from "../src/claude-cost.ts";
import { DriverState } from "../src/state.ts";

describe("driver state", () => {
  it("forgets sessions unused for 30 days instead of growing forever", () => {
    const db = Db.memory();
    const state = new DriverState(db);
    const old = new Date(Date.now() - 31 * 24 * 3_600_000).toISOString();
    db.run("INSERT INTO drivers_sessions (driver, session_id, prefix, current_hash, updated_at) VALUES (?, ?, ?, ?, ?)", ["cli:x", "old", "p", "h", old]);
    state.saveSession("cli:x", "new", { prefix: "p", currentHash: "h" });
    expect(state.session("cli:x", "old")).toBeUndefined();
    expect(state.session("cli:x", "new")).toEqual({ prefix: "p", currentHash: "h" });
  });

  it("keeps a bounded number of sessions in memory, dropping the least recently saved", () => {
    const state = new DriverState();
    state.saveSession("cli:x", "first", { prefix: "p", currentHash: "h" });
    for (let i = 0; i < 1_000; i++) state.saveSession("cli:x", `s${i}`, { prefix: "p", currentHash: "h" });
    expect(state.session("cli:x", "first")).toBeUndefined();
    expect(state.session("cli:x", "s0")).toBeDefined();
    expect(state.session("cli:x", "s999")).toBeDefined();
  });

  it("stamps stored times with the injected clock", () => {
    const db = Db.memory();
    const at = new Date("2026-03-01T12:00:00.000Z");
    const state = new DriverState(db, () => at);
    state.saveSession("cli:x", "s", { prefix: "p", currentHash: "h" });
    state.mergeWindows("cli:x", [{ name: "five_hour", usedFraction: 0.5 }]);
    state.recordCost("cli:x", "s", { total: 1, models: {} });
    for (const table of ["drivers_sessions", "drivers_usage_windows", "drivers_costs"]) {
      expect(db.get<{ updated_at: string }>(`SELECT updated_at FROM ${table}`)!.updated_at).toBe(at.toISOString());
    }
  });

  it("keeps the last cost snapshots of a session, in the Db and in memory", () => {
    for (const state of [new DriverState(Db.memory()), new DriverState()]) {
      for (let i = 1; i <= 10; i++) state.recordCost("cli:x", "s", { total: i / 100, models: { m: [i, 0, 0, i] } });
      const history = state.costHistory("cli:x", "s");
      expect(history.map((h) => h.total)).toEqual([0.03, 0.04, 0.05, 0.06, 0.07, 0.08, 0.09, 0.1]);
      expect(state.costHistory("cli:x", "other")).toEqual([]);
    }
  });
});

describe("claude cost", () => {
  it("splits a running total into turns and finds the base a resumed session restored", () => {
    expect(turnCostFromRunningTotal(0.05, 0.03)).toBeCloseTo(0.02);
    expect(turnCostFromRunningTotal(0.01, 0.03)).toBe(0.01);
    expect(turnCostFromRunningTotal(0.04, undefined)).toBe(0.04);
    const earlier = [
      { total: 0.01, models: { m: [10, 100, 0, 5] as [number, number, number, number] } },
      { total: 0.02, models: { m: [20, 200, 0, 10] as [number, number, number, number] } },
    ];
    const tokens = { input: 10, cacheRead: 100, cacheWrite: 0, output: 5 };
    expect(restoredCostBase(earlier, { total: 0.03, models: { m: [30, 300, 0, 15] } }, tokens)).toBe(0.02);
    expect(restoredCostBase(earlier, { total: 0.02, models: { m: [20, 200, 0, 10] } }, tokens)).toBe(0.01);
    expect(restoredCostBase([], { total: 0.01, models: { m: [10, 100, 0, 5] } }, tokens)).toBe(0);
    expect(claudeCostSnapshot(0.5, { m: { inputTokens: 1, cacheReadInputTokens: 2, cacheCreationInputTokens: 3, outputTokens: 4 } })).toEqual({ total: 0.5, models: { m: [1, 2, 3, 4] } });
    expect(claudeCostSnapshot(undefined, {})).toBeUndefined();
  });
});
