import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { createEngineSupervisor, type EngineChild, type EngineHealth, type EngineState } from "../src/index.ts";

class FakeChild extends EventEmitter implements EngineChild {
  pid = 4242;
  messages: unknown[] = [];
  killed = false;
  onStop: "exit" | "ignore" = "exit";
  postMessage(m: unknown) {
    this.messages.push(m);
    if ((m as { type?: string }).type === "engine.stop" && this.onStop === "exit") setImmediate(() => this.emit("exit", 0));
  }
  kill() {
    this.killed = true;
    setImmediate(() => this.emit("exit", 1));
    return true;
  }
}

const HEALTH: EngineHealth = { ok: true, version: "5.0.0", uptimeSec: 1 };

function setup(opts: { up?: () => boolean; onFork?: (c: FakeChild, n: number) => void; externalWaitMs?: number; requestShutdown?: () => Promise<boolean> } = {}) {
  const children: FakeChild[] = [];
  const states: EngineState[] = [];
  let listening = false;
  const client = {
    baseUrl: "http://127.0.0.1:8790",
    health: vi.fn(async () => ((opts.up?.() ?? listening) ? HEALTH : undefined)),
  };
  const sup = createEngineSupervisor({
    client,
    fork: () => {
      const c = new FakeChild();
      children.push(c);
      c.on("exit", () => {
        listening = false;
      });
      opts.onFork?.(c, children.length);
      return c;
    },
    healthPollMs: 1,
    bootTimeoutMs: 200,
    retryDelaysMs: [1, 1],
    stopTimeoutMs: 50,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    externalWaitMs: () => opts.externalWaitMs ?? 0,
    probeGapMs: 1,
    ...(opts.requestShutdown ? { requestShutdown: opts.requestShutdown } : {}),
  });
  sup.onState((s) => states.push(s));
  return { sup, children, states, client, listen: (v: boolean) => (listening = v) };
}

describe("createEngineSupervisor", () => {
  it("forks its own engine and reports running once /health answers", async () => {
    const env = setup({ onFork: () => setTimeout(() => env.listen(true), 5) });
    const s = await env.sup.start();
    expect(s).toEqual({ kind: "running", mode: "own", version: "5.0.0", pid: 4242 });
    expect(env.sup.owns()).toBe(true);
    expect(env.states.map((x) => x.kind)).toContain("starting");
  });

  it("attaches to an engine that already runs (Scheduled Task) and forks nothing", async () => {
    const env = setup({ up: () => true });
    await expect(env.sup.start()).resolves.toEqual({ kind: "running", mode: "external", version: "5.0.0" });
    expect(env.children).toHaveLength(0);
    expect(env.sup.owns()).toBe(false);
  });

  it("waits for a service engine before forking its own", async () => {
    let up = false;
    setTimeout(() => (up = true), 30);
    const env = setup({ up: () => up, externalWaitMs: 5_000 });
    await expect(env.sup.start()).resolves.toMatchObject({ kind: "running", mode: "external" });
    expect(env.children).toHaveLength(0);
  });

  it("retries with backoff and ends in failed with the host's reason; never throws", async () => {
    const env = setup({
      onFork: (c) => setImmediate(() => {
        c.emit("message", { type: "engine.failed", error: "listen EADDRINUSE 127.0.0.1:8790" });
        c.emit("exit", 1);
      }),
    });
    const s = await env.sup.start();
    expect(s).toEqual({ kind: "failed", detail: "listen EADDRINUSE 127.0.0.1:8790" });
    expect(env.children).toHaveLength(3);
    expect(env.states.filter((x) => x.kind === "restarting")).toHaveLength(2);
  });

  it("keeps the reason of a refused start (port in use) for the tray and the window", async () => {
    const env = setup({
      onFork: (c) => setImmediate(() => {
        c.emit("message", { type: "engine.failed", error: "engine refused to start: port-in-use (port 8790)", reason: "port-in-use", port: 8790 });
        c.emit("exit", 1);
      }),
    });
    await expect(env.sup.start()).resolves.toEqual({ kind: "failed", detail: "engine refused to start: port-in-use (port 8790)", reason: "port-in-use", port: 8790 });
  });

  it("gives up on a host that never answers within the boot timeout and kills it", async () => {
    const env = setup();
    const s = await env.sup.start();
    expect(s).toEqual({ kind: "failed", detail: "no answer from http://127.0.0.1:8790 within 0s" });
    expect(env.children.every((c) => c.killed)).toBe(true);
  });

  it("restarts an engine that crashes after start", async () => {
    const env = setup({ onFork: () => setTimeout(() => env.listen(true), 2) });
    await env.sup.start();
    env.children[0]!.emit("exit", 3);
    await vi.waitFor(() => expect(env.children).toHaveLength(2));
    await vi.waitFor(() => expect(env.sup.state()).toMatchObject({ kind: "running", mode: "own" }));
  });

  it("stop() asks nicely, kills after the timeout, and does not restart", async () => {
    const env = setup({ onFork: () => setTimeout(() => env.listen(true), 2) });
    await env.sup.start();
    env.children[0]!.onStop = "ignore";
    await env.sup.stop();
    expect(env.children[0]!.messages).toContainEqual({ type: "engine.stop" });
    expect(env.children[0]!.killed).toBe(true);
    expect(env.sup.state()).toEqual({ kind: "stopped" });
    await new Promise((r) => setTimeout(r, 30));
    expect(env.children).toHaveLength(1);
  });

  it("quit: POST /system/shutdown first, then engine.stop to the host, then wait for the exit", async () => {
    const order: string[] = [];
    const env = setup({
      onFork: (c) => {
        setTimeout(() => env.listen(true), 2);
        const post = c.postMessage.bind(c);
        c.postMessage = (m: unknown) => (order.push((m as { type: string }).type), post(m));
        c.on("exit", () => order.push("exit"));
      },
      requestShutdown: async () => (order.push("shutdown"), true),
    });
    await env.sup.start();
    await env.sup.stop();
    expect(order).toEqual(["shutdown", "engine.stop", "exit"]);
    expect(env.children[0]!.killed).toBe(false);
    expect(env.sup.state()).toEqual({ kind: "stopped" });
  });

  it("a refused or unreachable shutdown route still stops the engine through its host", async () => {
    const env = setup({ onFork: () => setTimeout(() => env.listen(true), 2), requestShutdown: async () => Promise.reject(new Error("ECONNREFUSED")) });
    await env.sup.start();
    await env.sup.stop();
    expect(env.children[0]!.messages).toContainEqual({ type: "engine.stop" });
    expect(env.sup.state()).toEqual({ kind: "stopped" });
  });

  it("an external engine is left alone on stop (no shutdown request)", async () => {
    const requestShutdown = vi.fn(async () => true);
    const env = setup({ up: () => true, requestShutdown });
    await env.sup.start();
    await env.sup.stop();
    expect(requestShutdown).not.toHaveBeenCalled();
  });

  it("recheck(): an own engine that stopped answering has its process ended and is restarted", async () => {
    const env = setup({ onFork: () => setTimeout(() => env.listen(true), 2) });
    await env.sup.start();
    expect(env.sup.state()).toMatchObject({ kind: "running", mode: "own" });
    env.listen(false);
    await env.sup.recheck();
    expect(env.children[0]!.messages).toContainEqual({ type: "engine.stop" });
    await vi.waitFor(() => expect(env.children).toHaveLength(2));
    await vi.waitFor(() => expect(env.sup.state()).toMatchObject({ kind: "running", mode: "own" }));
  });

  it("recheck(): an own engine that still answers is left running (a dropped stream alone is no reason)", async () => {
    const env = setup({ onFork: () => setTimeout(() => env.listen(true), 2) });
    await env.sup.start();
    await env.sup.recheck();
    expect(env.children[0]!.messages).toEqual([]);
    expect(env.children).toHaveLength(1);
  });

  it("kill() is a hard stop without restart (stop-all fallback)", async () => {
    const env = setup({ onFork: () => setTimeout(() => env.listen(true), 2) });
    await env.sup.start();
    expect(env.sup.kill("stopped by the user")).toBe(true);
    expect(env.sup.state()).toEqual({ kind: "stopped", detail: "stopped by the user" });
    await new Promise((r) => setTimeout(r, 30));
    expect(env.children).toHaveLength(1);
    expect(env.sup.kill("again")).toBe(false);
  });

  it("restart() during a pending retry really starts again (does not join the abandoned attempt)", async () => {
    const env = setup({ onFork: (c, n) => setImmediate(() => (n === 1 ? c.emit("exit", 1) : env.listen(true))) });
    const restarted = new Promise<EngineState>((resolve) => {
      const off = env.sup.onState((s) => {
        if (s.kind !== "restarting") return;
        off();
        resolve(env.sup.restart());
      });
    });
    void env.sup.start();
    await expect(restarted).resolves.toMatchObject({ kind: "running", mode: "own" });
    expect(env.sup.state()).toMatchObject({ kind: "running", mode: "own" });
  });

  it("stop() during the wait for a service engine ends the wait and never reports the late engine", async () => {
    let up = false;
    const env = setup({ up: () => up, externalWaitMs: 60_000 });
    const started = env.sup.start();
    await vi.waitFor(() => expect(env.client.health).toHaveBeenCalled());
    await env.sup.stop();
    up = true;
    await expect(started).resolves.toEqual({ kind: "stopped" });
    await new Promise((r) => setTimeout(r, 20));
    expect(env.sup.state()).toEqual({ kind: "stopped" });
    expect(env.children).toHaveLength(0);
  });

  it("recheck() forks an own engine when the external one is gone", async () => {
    let externalUp = true;
    const env = setup({ up: () => externalUp || env.children.length > 0 });
    await env.sup.start();
    externalUp = false;
    await expect(env.sup.recheck()).resolves.toMatchObject({ kind: "running", mode: "own" });
    expect(env.children).toHaveLength(1);
  });
});
