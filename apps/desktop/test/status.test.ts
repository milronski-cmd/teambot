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
    model.setPc({ active: true, state: "in-use", agentId: "agt_a", queue: [] });
    expect(model.view()).toMatchObject({ level: "pc-control", line: "Sanne bedient je pc", pcAgentName: "Sanne" });
    model.setPc({ active: true, state: "waiting-for-idle", agentId: "agt_a", queue: [] });
    expect(model.view()).toMatchObject({ level: "pc-control", line: "Sanne wacht om je pc te bedienen" });
    clock.advance(1_000);
  });

  it("explains a refused start in the user's language", () => {
    const { model } = make();
    model.setEngine({ kind: "failed", detail: "engine refused to start: port-in-use (port 4848)", reason: "port-in-use", port: 4848 });
    expect(model.view().line).toBe("Engine gestopt: poort 4848 is al in gebruik door een ander programma");
  });

  it("a snapshot never overwrites what newer events said; untouched entities take the snapshot", () => {
    const { model } = make();
    model.setEngine({ kind: "running", mode: "external" });
    model.setConnected(true);
    const agent = (id: string, state: string) => ({ agent: { id, name: id }, status: { agentId: id, state, spentTodayUsd: 0 } as never });
    model.seed({ agents: [agent("agt_a", "idle"), agent("agt_b", "idle")], approvals: [approval("apr_old") as never] }, 10);
    expect(model.view()).toMatchObject({ working: 0, waiting: 1 });

    model.apply(ev("agent.status", { agentId: "agt_a", state: "working", spentTodayUsd: 0 }, { seq: 21 }));
    model.apply(ev("approval.resolved", approval("apr_old", "approved"), { seq: 22 }));
    model.apply(ev("approval.requested", approval("apr_new"), { seq: 23 }));
    model.seed({ agents: [agent("agt_a", "idle"), agent("agt_b", "working")], approvals: [approval("apr_old") as never] }, 20);
    expect(model.view()).toMatchObject({ working: 2, waiting: 1 });

    model.seed({ agents: [agent("agt_a", "idle")], approvals: [] }, 30);
    expect(model.view()).toMatchObject({ working: 0, waiting: 0 });
  });

  it("forgets removed agents", () => {
    const { model } = make();
    model.setEngine({ kind: "running", mode: "external" });
    model.setConnected(true);
    model.apply(ev("agent.status", { agentId: "agt_x", state: "working", spentTodayUsd: 0 }));
    expect(model.view().working).toBe(1);
    model.apply(ev("agent.removed", { agentId: "agt_x" }));
    expect(model.view().working).toBe(0);
  });

  it("refresh() re-emits an unchanged view (language switch)", () => {
    const { model, views } = make();
    model.setEngine({ kind: "running", mode: "own" });
    const before = views.length;
    model.refresh();
    expect(views.length).toBe(before + 1);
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
