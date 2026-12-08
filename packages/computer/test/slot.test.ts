import { afterEach, describe, expect, it, vi } from "vitest";
import { buildIdentity } from "../src/browser/identity.ts";
import { BrowserSlot, COOLDOWN_MS, type SlotOptions } from "../src/browser/slot.ts";
import { FakeLauncher } from "./fakes.ts";

const identity = buildIdentity({ product: "chrome", version: "143", locale: "nl-NL", timezoneId: "Europe/Amsterdam" });

function slot(launcher: FakeLauncher, over: Partial<SlotOptions> = {}) {
  let t = 1_000_000;
  const clock = { now: () => t, advance: (ms: number) => { t += ms; } };
  const s = new BrowserSlot({
    key: "agt_1",
    profileDir: "C:/home/agt_1/profile",
    headless: true,
    exposeCdp: true,
    idleMs: 0,
    launcher,
    browser: async () => ({ executablePath: "chrome.exe", identity }),
    now: clock.now,
    ...over,
  });
  return { s, clock };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("BrowserSlot", () => {
  it("shares one launch between concurrent callers", async () => {
    const launcher = new FakeLauncher();
    launcher.delayMs = 20;
    const { s } = slot(launcher);
    const [a, b, c] = await Promise.all([s.ensure(), s.ensure(), s.page()]);
    expect(launcher.launches).toHaveLength(1);
    expect(a).toBe(b);
    expect(c).toBeDefined();
    expect(s.state).toBe("ready");
    expect(s.cdpUrl).toBe("http://127.0.0.1:9001");
  });

  it("lets a tool call that arrives during an idle close wait for a fresh browser", async () => {
    const launcher = new FakeLauncher();
    let release!: () => void;
    const { s } = slot(launcher, { beforeClose: () => new Promise<void>((r) => { release = r; }) });
    await s.ensure();
    const first = launcher.last;
    const closing = s.close("idle");
    await new Promise((r) => setTimeout(r, 0));
    const call = s.run(async (_page, context) => context);
    release();
    await closing;
    const ctx = await call;
    expect(first.closed).toBe(true);
    expect(ctx).toBe(launcher.last as unknown);
    expect(launcher.launches).toHaveLength(2);
  });

  it("always relaunches on the same profile directory, never a fresh one", async () => {
    const launcher = new FakeLauncher();
    const { s } = slot(launcher);
    await s.ensure();
    await s.close("idle");
    expect(s.state).toBe("sleeping");
    launcher.failNext = 1;
    await expect(s.ensure()).rejects.toThrow(/profile in use/);
    await s.ensure();
    expect(new Set(launcher.launches.map((l) => l.userDataDir))).toEqual(new Set(["C:/home/agt_1/profile"]));
  });

  it("does not relaunch by itself after a crash", async () => {
    const launcher = new FakeLauncher();
    const closed: string[] = [];
    const { s, clock } = slot(launcher, { onClosed: (r) => closed.push(r) });
    await s.ensure();
    clock.advance(60_000);
    launcher.last.crash();
    await new Promise((r) => setTimeout(r, 0));
    expect(s.state).toBe("sleeping");
    expect(closed).toEqual(["crash"]);
    expect(launcher.launches).toHaveLength(1);
    await s.page();
    expect(launcher.launches).toHaveLength(2);
  });

  it("pauses after repeated failures instead of looping", async () => {
    const launcher = new FakeLauncher();
    const { s, clock } = slot(launcher);
    launcher.failNext = 5;
    for (let i = 0; i < 3; i++) await expect(s.ensure()).rejects.toThrow(/profile in use/);
    expect(s.state).toBe("error");
    await expect(s.ensure()).rejects.toThrow(/did not start 3 times/);
    expect(launcher.launches).toHaveLength(3);
    clock.advance(COOLDOWN_MS + 1);
    await expect(s.ensure()).rejects.toThrow(/profile in use/);
    expect(launcher.launches).toHaveLength(4);
  });

  it("counts a browser that dies right after starting as a failure", async () => {
    const launcher = new FakeLauncher();
    const { s } = slot(launcher);
    for (let i = 0; i < 3; i++) {
      await s.ensure();
      launcher.last.crash();
      await new Promise((r) => setTimeout(r, 0));
    }
    expect(s.state).toBe("error");
    await expect(s.ensure()).rejects.toThrow(/did not start/);
  });

  it("closes after idle time but not while a tool runs or someone watches", async () => {
    vi.useFakeTimers();
    const launcher = new FakeLauncher();
    const { s } = slot(launcher, { idleMs: 1000 });
    let release!: () => void;
    const running = s.run(() => new Promise<void>((r) => { release = r; }));
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.state).toBe("busy");
    release();
    await running;
    expect(s.state).toBe("ready");
    const view = s.screencast()[Symbol.asyncIterator]();
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.running).toBe(true);
    await view.return?.();
    await vi.advanceTimersByTimeAsync(1500);
    expect(s.running).toBe(false);
    expect(s.state).toBe("sleeping");
  });

  it("streams frames of the active tab and never wakes a sleeping browser to watch", async () => {
    const launcher = new FakeLauncher();
    const { s } = slot(launcher);
    const frames = s.screencast()[Symbol.asyncIterator]();
    await new Promise((r) => setTimeout(r, 0));
    expect(launcher.launches).toHaveLength(0);
    await s.ensure();
    await new Promise((r) => setTimeout(r, 0));
    const page = launcher.last.pagesList[0]!;
    expect(page.casting).toBe(true);
    page.frame(1);
    const f = await frames.next();
    expect(f.value).toMatchObject({ mime: "image/jpeg", width: 1280, height: 800 });
    const tab = await launcher.last.newPage();
    await new Promise((r) => setTimeout(r, 0));
    expect(page.casting).toBe(false);
    expect(tab.casting).toBe(true);
    await s.close("release");
    expect((await frames.next()).done).toBe(true);
    expect(s.state).toBe("stopped");
  });
});
