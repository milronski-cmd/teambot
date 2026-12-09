import { describe, expect, it } from "vitest";
import { createPcControlTracker, PC_FREE, type PcControlState } from "../src/index.ts";
import { ev, toolCall } from "./helpers.ts";

const host = (data: Record<string, unknown>) => ev("host.control", { queue: [], ...data });

describe("createPcControlTracker", () => {
  const make = () => {
    const tracker = createPcControlTracker();
    const seen: PcControlState[] = [];
    tracker.onChange((s) => seen.push(s));
    return { tracker, seen };
  };

  it("shows nothing without host.control: tool calls are not guessed at (doing nothing is right)", () => {
    const { tracker, seen } = make();
    tracker.apply(toolCall("agt_a", "computer_click"));
    tracker.apply(toolCall("agt_a", "browser_click"));
    tracker.apply(ev("agent.status", { agentId: "agt_a", state: "working" }));
    tracker.apply(host({ state: "garbage" }));
    expect(tracker.state()).toEqual(PC_FREE);
    expect(seen).toEqual([]);
  });

  it("follows host.control: in use, waiting for the user to be idle, the queue, free again", () => {
    const { tracker, seen } = make();
    tracker.apply(host({ agentId: "agt_a", state: "waiting-for-idle", since: "2026-12-09T10:00:00.000Z" }));
    expect(tracker.state()).toEqual({ active: true, state: "waiting-for-idle", agentId: "agt_a", since: "2026-12-09T10:00:00.000Z", queue: [] });
    tracker.apply(host({ agentId: "agt_a", state: "in-use", since: "2026-12-09T10:01:00.000Z", queue: ["agt_b"] }));
    expect(tracker.state()).toMatchObject({ active: true, state: "in-use", agentId: "agt_a", queue: ["agt_b"] });
    tracker.apply(host({ state: "free", stoppedUntil: "2026-12-09T10:20:00.000Z" }));
    expect(tracker.state()).toEqual({ active: false, state: "free", queue: [], stoppedUntil: "2026-12-09T10:20:00.000Z" });
    expect(seen.map((s) => s.state)).toEqual(["waiting-for-idle", "in-use", "free"]);
  });

  it("an in-use state without an agent is not shown as control", () => {
    const { tracker } = make();
    tracker.apply(host({ state: "in-use" }));
    expect(tracker.state().active).toBe(false);
  });

  it("a snapshot older than the last host.control event is ignored; a current one applies", () => {
    const { tracker } = make();
    tracker.apply(ev("host.control", { agentId: "agt_a", state: "in-use", queue: [] }, { seq: 50 }));
    tracker.seed({ state: "free", queue: [] }, 40);
    expect(tracker.state()).toMatchObject({ active: true, agentId: "agt_a" });
    tracker.seed({ state: "free", queue: [] }, 50);
    expect(tracker.state().active).toBe(false);
  });

  it("set() takes the engine's answer to POST /host/stop; clear() when the engine is gone; repeats emit once", () => {
    const { tracker, seen } = make();
    tracker.apply(host({ agentId: "agt_a", state: "in-use" }));
    tracker.apply(host({ agentId: "agt_a", state: "in-use" }));
    tracker.set({ state: "free", queue: [], stoppedUntil: "2026-12-09T11:00:00.000Z" });
    expect(tracker.state()).toMatchObject({ active: false, stoppedUntil: "2026-12-09T11:00:00.000Z" });
    tracker.apply(host({ agentId: "agt_b", state: "in-use" }));
    tracker.clear();
    expect(seen.map((s) => s.active)).toEqual([true, false, true, false]);
  });
});
