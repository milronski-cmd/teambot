import { describe, expect, it } from "vitest";
import { createPcControlTracker, type PcControlState } from "../src/index.ts";
import { ev, manualClock, toolCall } from "./helpers.ts";

describe("createPcControlTracker", () => {
  const make = () => {
    const clock = manualClock(1_000);
    const tracker = createPcControlTracker({ holdMs: 20_000, ...clock });
    const seen: PcControlState[] = [];
    tracker.onChange((s) => seen.push(s));
    return { clock, tracker, seen };
  };

  it("shows nothing for agents that do not touch the user's screen (doing nothing is right)", () => {
    const { tracker, seen } = make();
    tracker.apply(toolCall("agt_a", "browser_click"));
    tracker.apply(toolCall("agt_a", "shell"));
    tracker.apply(toolCall("agt_a", "mcp:gsc:query"));
    tracker.apply(ev("agent.status", { agentId: "agt_a", state: "working" }));
    expect(tracker.state()).toEqual({ active: false });
    expect(seen).toEqual([]);
  });

  it("an input tool means operating, a screenshot means looking", () => {
    const { tracker } = make();
    tracker.apply(toolCall("agt_a", "computer_screenshot"));
    expect(tracker.state()).toMatchObject({ active: true, agentId: "agt_a", mode: "view" });
    tracker.apply(toolCall("agt_a", "computer_click"));
    expect(tracker.state()).toMatchObject({ active: true, mode: "operate" });
    tracker.apply(toolCall("agt_a", "computer_screenshot"));
    expect(tracker.state()).toMatchObject({ mode: "operate" });
  });

  it("ends with the run, with a non-working status, or after holdMs without calls", () => {
    const { tracker, clock } = make();
    tracker.apply(toolCall("agt_a", "computer_type", "run_1"));
    tracker.apply(ev("run.finished", { id: "run_1" }, { runId: "run_1" }));
    expect(tracker.state().active).toBe(false);

    tracker.apply(toolCall("agt_b", "computer_key", "run_2"));
    tracker.apply(ev("agent.status", { agentId: "agt_b", state: "idle" }));
    expect(tracker.state().active).toBe(false);

    tracker.apply(toolCall("agt_c", "computer_click", "run_3"));
    clock.advance(19_000);
    expect(tracker.state().active).toBe(true);
    tracker.apply(toolCall("agt_c", "computer_click", "run_3"));
    clock.advance(19_000);
    expect(tracker.state().active).toBe(true);
    clock.advance(1_500);
    expect(tracker.state().active).toBe(false);
  });

  it("host.control (proposed event) is authoritative and sticky until free", () => {
    const { tracker, clock, seen } = make();
    tracker.apply(ev("host.control", { agentId: "agt_a", state: "in-use", since: "2026-12-09T10:00:00.000Z", queue: [] }));
    clock.advance(120_000);
    tracker.apply(ev("run.finished", { id: "run_x" }, { runId: "run_x" }));
    expect(tracker.state()).toMatchObject({ active: true, agentId: "agt_a", mode: "operate", since: "2026-12-09T10:00:00.000Z" });
    tracker.apply(ev("host.control", { state: "free", queue: [] }));
    expect(tracker.state().active).toBe(false);
    expect(seen.map((s) => s.active)).toEqual([true, false]);
  });

  it("clear() after stop-all hides the indicator; repeated identical states emit once", () => {
    const { tracker, seen } = make();
    tracker.apply(toolCall("agt_a", "computer_click"));
    tracker.apply(toolCall("agt_a", "computer_click"));
    tracker.clear();
    expect(seen.map((s) => s.active)).toEqual([true, false]);
  });
});
