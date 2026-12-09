import { StopAllResult, type HostControl } from "@teambot/contracts";
import { describe, expect, it, vi } from "vitest";
import { createHostStop, createResumeAll, createStopAll, EngineHttpError, type DesktopNotice, type StopAllOutcome } from "../src/index.ts";
import { nl } from "./helpers.ts";

const okResult = StopAllResult.parse({
  ok: true, gateHalted: true, hostStopped: true, schedulerStopped: true, pausedTasks: ["tsk_1"], stoppedRuns: ["run_1", "run_2"], releasedComputers: [], errors: [],
});

describe("createStopAll", () => {
  it("asks the engine to stop everything and reports what stopped", async () => {
    const notices: DesktopNotice[] = [];
    const onStopped = vi.fn();
    const kill = vi.fn(() => true);
    const stop = createStopAll({ client: { stopAll: async () => okResult }, supervisor: { kill, owns: () => true }, notify: (n) => notices.push(n), t: nl, onStopped });
    await expect(stop()).resolves.toEqual({ kind: "stopped", result: okResult });
    expect(onStopped).toHaveBeenCalledWith({ kind: "stopped", result: okResult });
    expect(kill).not.toHaveBeenCalled();
    expect(notices[0]).toEqual({ title: "Alle agents gestopt", body: "2 run(s) gestopt, 1 taak/taken gepauzeerd. Via het TeamBot-icoon laat je agents weer werken.", urgent: false });
  });

  it("kills its own engine (without restart) when the engine does not answer", async () => {
    const kill = vi.fn(() => true);
    const stop = createStopAll({ client: { stopAll: async () => Promise.reject(new Error("timeout")) }, supervisor: { kill, owns: () => true }, notify: () => {}, t: nl });
    await expect(stop()).resolves.toEqual({ kind: "killed", detail: "timeout" });
    expect(kill).toHaveBeenCalledWith("stopped by the user: timeout");
  });

  it("reports an urgent failure for an external engine it cannot kill", async () => {
    const notices: DesktopNotice[] = [];
    const stop = createStopAll({ client: { stopAll: async () => Promise.reject(new Error("ECONNREFUSED")) }, supervisor: { kill: () => false, owns: () => false }, notify: (n) => notices.push(n), t: nl });
    await expect(stop()).resolves.toEqual({ kind: "failed", detail: "ECONNREFUSED" });
    expect(notices[0]).toMatchObject({ title: "Stoppen is niet gelukt", urgent: true });
  });

  it("presses during a running stop share one request", async () => {
    let calls = 0;
    let release: (v: StopAllResult) => void = () => {};
    const stop = createStopAll({
      client: { stopAll: () => { calls++; return new Promise<StopAllResult>((r) => (release = r)); } },
      supervisor: { kill: () => false, owns: () => false },
      notify: () => {},
      t: nl,
    });
    const a = stop();
    const b = stop();
    release(okResult);
    await Promise.all([a, b]);
    expect(calls).toBe(1);
    const c = stop();
    release(okResult);
    await c;
    expect(calls).toBe(2);
  });
});

describe("createResumeAll", () => {
  it("lifts the kill switch and says paused tasks stay paused; a failure is reported, not swallowed", async () => {
    const notices: DesktopNotice[] = [];
    const onResumed = vi.fn();
    const resume = createResumeAll({ client: { resumeAll: async () => {} }, notify: (n) => notices.push(n), t: nl, onResumed });
    await expect(resume()).resolves.toEqual({ kind: "resumed" });
    expect(onResumed).toHaveBeenCalledOnce();
    expect(notices[0]).toMatchObject({ title: "Agents werken weer", body: "Gepauzeerde taken hervat je één voor één in het dashboard." });

    const failing = createResumeAll({ client: { resumeAll: async () => Promise.reject(new EngineHttpError(503, "POST /resume-all -> 503")) }, notify: (n) => notices.push(n), t: nl });
    await expect(failing()).resolves.toEqual({ kind: "failed", detail: "POST /resume-all -> 503" });
    expect(notices.at(-1)).toMatchObject({ title: "Hervatten is niet gelukt" });
  });
});

describe("createHostStop", () => {
  const stopped: HostControl = { state: "free", queue: [], stoppedUntil: "2026-12-09T10:30:00.000Z" };

  it("stops PC control, hands the new state to the indicator and says until when", async () => {
    const notices: DesktopNotice[] = [];
    const onStopped = vi.fn();
    const escalate = vi.fn();
    const stop = createHostStop({ client: { hostStop: async () => stopped }, escalate, notify: (n) => notices.push(n), t: nl, onStopped, formatTime: () => "10:30" });
    await expect(stop()).resolves.toEqual({ kind: "stopped", host: stopped });
    expect(onStopped).toHaveBeenCalledWith(stopped);
    expect(escalate).not.toHaveBeenCalled();
    expect(notices[0]).toEqual({
      title: "Pc-bediening gestopt", body: "Geen agent neemt je muis en toetsenbord over tot 10:30. In het dashboard kun je het eerder weer toestaan.", urgent: false,
    });
  });

  it("never fails silently: an engine that cannot stop host control gets the kill switch", async () => {
    const killed: StopAllOutcome = { kind: "killed", detail: "timeout" };
    const escalate = vi.fn(async () => killed);
    const stop = createHostStop({ client: { hostStop: async () => Promise.reject(new Error("timeout")) }, escalate, notify: () => {}, t: nl });
    await expect(stop()).resolves.toEqual({ kind: "escalated", detail: "timeout", outcome: killed });
    expect(escalate).toHaveBeenCalledOnce();
  });
});
