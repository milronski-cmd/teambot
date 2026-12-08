import { describe, expect, it, vi } from "vitest";
import { createStopAll, StopAllResult, type DesktopNotice } from "../src/index.ts";
import { nl } from "./helpers.ts";

const okResult = StopAllResult.parse({ ok: true, stoppedRuns: ["run_1", "run_2"], pausedTasks: ["tsk_1"] });

describe("createStopAll", () => {
  it("asks the engine to stop everything and clears the indicator", async () => {
    const notices: DesktopNotice[] = [];
    const onStopped = vi.fn();
    const kill = vi.fn(() => true);
    const stop = createStopAll({ client: { stopAll: async () => okResult }, supervisor: { kill, owns: () => true }, notify: (n) => notices.push(n), t: nl, onStopped });
    await expect(stop()).resolves.toEqual({ kind: "stopped", result: okResult });
    expect(onStopped).toHaveBeenCalledOnce();
    expect(kill).not.toHaveBeenCalled();
    expect(notices[0]).toEqual({ title: "Alle agents gestopt", body: "2 taak/taken gestopt, 1 gepauzeerd.", urgent: false });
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
