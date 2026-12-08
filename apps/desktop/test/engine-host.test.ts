import { describe, expect, it, vi } from "vitest";
import { createEngineClient, pickStart, runEngineHost, startOptionsFromEnv, type HostToShell } from "../src/index.ts";
import type { FakeEngine } from "./fixtures/fake-engine.ts";

const fakePort = () => {
  const sent: HostToShell[] = [];
  let listener: ((e: { data: unknown }) => void) | undefined;
  return {
    sent,
    port: { postMessage: (m: unknown) => sent.push(m as HostToShell), on: (_: "message", l: (e: { data: unknown }) => void) => (listener = l) },
    send: (data: unknown) => listener?.({ data }),
  };
};

describe("pickStart", () => {
  it("prefers startEngine, then start, main, default", () => {
    const f = () => {};
    expect(pickStart({ start: f, startEngine: f })?.name).toBe("startEngine");
    expect(pickStart({ main: f, start: f })?.name).toBe("start");
    expect(pickStart({ default: f })?.name).toBe("default");
    expect(pickStart({ createApp: f })).toBeUndefined();
  });

  it("reads start options from the environment the shell sets", () => {
    const signal = new AbortController().signal;
    expect(startOptionsFromEnv({ TEAMBOT_HOME: "C:/h", TEAMBOT_PORT: "8790", TEAMBOT_WEB_DIST: "C:/w" }, signal)).toEqual({
      home: "C:/h", host: "127.0.0.1", port: 8790, webDistDir: "C:/w", signal, launchedBy: "desktop",
    });
  });
});

describe("runEngineHost", () => {
  it("starts the server module, answers on /health, and closes it on engine.stop", async () => {
    const p = fakePort();
    const exit = vi.fn();
    let engine: FakeEngine | undefined;
    const fixture = await import("./fixtures/fake-engine.ts");
    await runEngineHost({
      port: p.port,
      env: { TEAMBOT_ENGINE_MODULE: "fake", TEAMBOT_PORT: "0", TEAMBOT_HOME: "unused" },
      importModule: async () => ({
        startEngine: async (o: { port: number }) => (engine = await fixture.startEngine({ port: o.port })),
      }),
      exit,
    });
    expect(p.sent.map((m) => m.type)).toEqual(["engine.loaded", "engine.started"]);
    expect(p.sent[1]).toMatchObject({ via: "startEngine", url: engine!.url });
    await expect(createEngineClient({ baseUrl: engine!.url }).health()).resolves.toMatchObject({ ok: true });
    p.send({ type: "engine.stop" });
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    await expect(createEngineClient({ baseUrl: engine!.url }).health(500)).resolves.toBeUndefined();
  });

  it("accepts a wrapped handle ({ ok: true, engine }) and reports a refusal ({ ok: false, reason }) as a failure", async () => {
    const a = fakePort();
    const stop = vi.fn(async () => {});
    const exitA = vi.fn();
    await runEngineHost({ port: a.port, env: {}, importModule: async () => ({ startEngine: async () => ({ ok: true, engine: { url: "http://127.0.0.1:1", stop } }) }), exit: exitA });
    expect(a.sent.at(-1)).toEqual({ type: "engine.started", via: "startEngine", url: "http://127.0.0.1:1" });
    a.send({ type: "engine.stop" });
    await vi.waitFor(() => expect(exitA).toHaveBeenCalledWith(0));
    expect(stop).toHaveBeenCalledOnce();

    const b = fakePort();
    const exitB = vi.fn();
    await runEngineHost({ port: b.port, env: {}, importModule: async () => ({ startEngine: async () => ({ ok: false, reason: "port-in-use", port: 8790 }) }), exit: exitB });
    expect(b.sent.at(-1)).toEqual({ type: "engine.failed", error: "engine refused to start: port-in-use (port 8790)" });
    expect(exitB).toHaveBeenCalledWith(1);
  });

  it("reports a module without a start export (today's apps/server) instead of pretending", async () => {
    const p = fakePort();
    const exit = vi.fn();
    await runEngineHost({ port: p.port, env: {}, importModule: async () => ({ createApp: () => {}, EXTRA_ROUTES: {} }), exit });
    expect(p.sent).toEqual([{ type: "engine.loaded", module: "@teambot/server", start: null, exports: ["EXTRA_ROUTES", "createApp"] }]);
    expect(exit).not.toHaveBeenCalled();
  });

  it("reports import and start failures and exits 1", async () => {
    const a = fakePort();
    const exitA = vi.fn();
    await runEngineHost({ port: a.port, env: { TEAMBOT_ENGINE_MODULE: "nope" }, importModule: async () => Promise.reject(new Error("not found")), exit: exitA });
    expect(a.sent).toEqual([{ type: "engine.failed", error: "cannot load nope: not found" }]);
    expect(exitA).toHaveBeenCalledWith(1);

    const b = fakePort();
    const exitB = vi.fn();
    await runEngineHost({ port: b.port, env: {}, importModule: async () => ({ start: async () => Promise.reject(new Error("EADDRINUSE 8790")) }), exit: exitB });
    expect(b.sent.at(-1)).toEqual({ type: "engine.failed", error: "EADDRINUSE 8790" });
    expect(exitB).toHaveBeenCalledWith(1);
  });
});
