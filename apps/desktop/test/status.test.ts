import { describe, expect, it } from "vitest";
import { createStatusModel, type StatusView } from "../src/index.ts";
import { ev, manualClock, nl } from "./helpers.ts";

const approval = (id: string, status = "pending") => ({
  id, agentId: "agt_a", kind: "tool-call", title: "Publiceren?", explanation: "x", payload: {}, scope: "once", status, createdAt: "2026-12-09T10:00:00.000Z",
});

describe("createStatusModel", () => {
  const make = () => {
    const clock = manualClock();
    const model = createStatusModel({ t: nl, debounceMs: 500, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    const views: StatusView[] = [];
    model.onChange((v) => views.push(v));
    return { clock, model, views };
  };

  it("follows the engine before anything else", () => {
    const { model } = make();
    expect(model.view()).toMatchObject({ level: "off", line: "Engine start…" });
    model.setEngine({ kind: "failed", detail: "poort bezet" });
    expect(model.view()).toMatchObject({ level: "error", line: "Engine gestopt: poort bezet" });
    model.setEngine({ kind: "running", mode: "own" });
    expect(model.view()).toMatchObject({ level: "off", line: "Geen verbinding met de Engine", ownEngine: true });
  });

  it("idle, working, needs-you and pc-control levels", () => {
    const { model, clock } = make();
    model.setEngine({ kind: "running", mode: "external" });
    model.setConnected(true);
    expect(model.view()).toMatchObject({ level: "idle", line: "Geen agent aan het werk", ownEngine: false });
    model.seed({ agents: [{ agent: { id: "agt_a", name: "Sanne" }, status: { agentId: "agt_a", state: "working", spentTodayUsd: 0 } }] });
    expect(model.view()).toMatchObject({ level: "working", working: 1 });
    model.apply(ev("approval.requested", approval("apr_1")));
    expect(model.view()).toMatchObject({ level: "needs-you", waiting: 1, line: "1 wacht(en) op jou · 1 agent(s) aan het werk" });
    model.apply(ev("approval.resolved", approval("apr_1", "approved")));
    expect(model.view().waiting).toBe(0);
    model.setPc({ active: true, agentId: "agt_a", mode: "operate" });
    expect(model.view()).toMatchObject({ level: "pc-control", line: "Sanne bedient je pc", pcAgentName: "Sanne" });
    clock.advance(1_000);
  });

  it("coalesces bursts of events into one update and skips unchanged views", () => {
    const { model, views, clock } = make();
    model.setEngine({ kind: "running", mode: "own" });
    model.setConnected(true);
    const before = views.length;
    for (let i = 0; i < 50; i++) model.apply(ev("agent.status", { agentId: `agt_${i % 3}`, state: i % 2 ? "working" : "idle", spentTodayUsd: 0 }));
    expect(views.length).toBe(before);
    clock.advance(500);
    expect(views.length).toBe(before + 1);
    model.apply(ev("agent.status", { agentId: "agt_0", state: "idle", spentTodayUsd: 0 }));
    model.apply(ev("system", { level: "info", message: "ignored" }));
    clock.advance(500);
    expect(views.length).toBe(before + 1);
  });
});
