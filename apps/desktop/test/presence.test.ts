import type { Presence, Where } from "@teambot/contracts";
import { describe, expect, it, vi } from "vitest";
import { createKeepAwake, createPresenceReporter, PRESENCE_INTERVAL_MS, type Log } from "../src/index.ts";
import { manualClock } from "./helpers.ts";

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("createPresenceReporter", () => {
  it("reports at start and well within the engine's 90 s window, then stops", async () => {
    expect(PRESENCE_INTERVAL_MS).toBeLessThanOrEqual(45_000);
    const clock = manualClock();
    const sent: Presence[] = [];
    let idle = 5;
    const r = createPresenceReporter({
      idleSeconds: () => idle, isLocked: () => false, report: async (p) => (sent.push(p), "pc"), setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    });
    expect(sent).toEqual([]);
    r.start();
    await flush();
    expect(sent).toEqual([{ idleSeconds: 5, locked: false, shell: "desktop" }]);
    idle = 35;
    clock.advance(PRESENCE_INTERVAL_MS);
    await flush();
    expect(sent.at(-1)).toEqual({ idleSeconds: 35, locked: false, shell: "desktop" });
    r.stop();
    expect(clock.pending()).toBe(0);
    clock.advance(PRESENCE_INTERVAL_MS * 3);
    await flush();
    expect(sent).toHaveLength(2);
  });

  it("lock events count even when the idle-state probe cannot tell; unlock clears them", async () => {
    const sent: Presence[] = [];
    const r = createPresenceReporter({ idleSeconds: () => 0, isLocked: () => false, report: async (p) => (sent.push(p), "away"), setTimer: () => 0, clearTimer: () => {} });
    r.start();
    r.setLocked(true);
    await flush();
    await flush();
    expect(sent.at(-1)?.locked).toBe(true);
    r.setLocked(false);
    await flush();
    await flush();
    expect(sent.at(-1)?.locked).toBe(false);
  });

  it("never overlaps requests and logs a failure once, not every tick", async () => {
    const warn = vi.fn();
    const log: Log = { info: () => {}, warn, error: () => {} };
    let pending: Array<(w: Where) => void> = [];
    let fail = false;
    const report = vi.fn(() => (fail ? Promise.reject(new Error("ECONNREFUSED")) : new Promise<Where>((res) => pending.push(res))));
    const r = createPresenceReporter({ idleSeconds: () => 1, isLocked: () => false, report, log, setTimer: () => 0, clearTimer: () => {} });
    r.start();
    r.nudge();
    r.nudge();
    expect(report).toHaveBeenCalledOnce();
    pending.shift()!("pc");
    await flush();
    expect(report).toHaveBeenCalledTimes(2);
    pending.shift()!("pc");
    await flush();
    pending = [];
    fail = true;
    r.nudge();
    await flush();
    r.nudge();
    await flush();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0]![0]).toContain("ECONNREFUSED");
  });
});

describe("createKeepAwake", () => {
  const make = (enabled = true) => {
    const clock = manualClock();
    let on = enabled;
    const blocker = { start: vi.fn(() => 7), stop: vi.fn() };
    const k = createKeepAwake({ blocker, enabled: () => on, graceMs: 60_000, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
    return { k, blocker, clock, set: (v: boolean) => (on = v) };
  };

  it("holds the PC awake while busy, across a short pause, and lets it sleep after the grace period", () => {
    const { k, blocker, clock } = make();
    k.update(false);
    expect(blocker.start).not.toHaveBeenCalled();
    k.update(true);
    k.update(true);
    expect(blocker.start).toHaveBeenCalledOnce();
    k.update(false);
    clock.advance(30_000);
    k.update(true);
    clock.advance(60_000);
    expect(blocker.stop).not.toHaveBeenCalled();
    k.update(false);
    clock.advance(60_000);
    expect(blocker.stop).toHaveBeenCalledWith(7);
    expect(k.active()).toBe(false);
  });

  it("an idle TeamBot or a user who turned it off never holds the PC awake", () => {
    const off = make(false);
    off.k.update(true);
    expect(off.blocker.start).not.toHaveBeenCalled();
    const on = make();
    on.k.update(true);
    on.set(false);
    on.k.update(true);
    expect(on.blocker.stop).toHaveBeenCalledOnce();
    on.k.update(true);
    on.k.dispose();
    expect(on.blocker.stop).toHaveBeenCalledOnce();
  });
});
