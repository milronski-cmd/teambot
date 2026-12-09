import { join } from "node:path";
import type { EngineStartOptions } from "@teambot/contracts";
import { describe, expect, it, vi } from "vitest";
import { checkStartResult, createEngineClient, engineEnv, resolveDesktopConfig, resourceRoots, runEngineHost, startFunction, startOptionsFromEnv, type HostToShell } from "../src/index.ts";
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

describe("engine start contract", () => {
  it("takes only startEngine (contracts StartEngine)", () => {
    const f = () => {};
    expect(startFunction({ startEngine: f, start: f })).toBe(f);
    expect(startFunction({ start: f, main: f, default: f })).toBeUndefined();
  });

  it("checks the result against EngineStartResult", () => {
    const stop = async () => {};
    expect(checkStartResult({ ok: true, engine: { url: "http://127.0.0.1:1", port: 1, stop } })).toMatchObject({ ok: true });
    expect(checkStartResult({ ok: false, reason: "port-in-use", port: 8790 })).toEqual({ ok: false, reason: "port-in-use", port: 8790 });
    expect(checkStartResult({ ok: false, reason: "already-running" })).toEqual({ ok: false, reason: "already-running" });
    expect(checkStartResult({ url: "http://127.0.0.1:1", close: stop })).toBeUndefined();
    expect(checkStartResult({ ok: false, reason: "tired" })).toBeUndefined();
    expect(checkStartResult(undefined)).toBeUndefined();
  });

  it("reads EngineStartOptions from the contract ENV the shell sets", () => {
    const signal = new AbortController().signal;
    const opts: EngineStartOptions = startOptionsFromEnv(
      { TEAMBOT_HOME: "C:/h", TEAMBOT_PORT: "8790", TEAMBOT_WEB_DIST: "C:/w", TEAMBOT_RESOURCES_DIR: "C:/r", TEAMBOT_VERSION: "5.0.0" },
      signal,
    );
    expect(opts).toEqual({ home: "C:/h", host: "127.0.0.1", port: 8790, webDistDir: "C:/w", resourcesDir: "C:/r", version: "5.0.0", signal, launchedBy: "desktop" });
    expect(startOptionsFromEnv({ TEAMBOT_PORT: "nope" }, signal)).toEqual({ host: "127.0.0.1", signal, launchedBy: "desktop" });
  });

  it("gives the engine its resources: resources/ installed, the repo in dev; the user's own values win", () => {
    expect(resourceRoots({ packaged: true, resourcesPath: "C:/App/resources", appDir: "x" })).toEqual({ resourcesDir: "C:/App/resources", webDistDir: join("C:/App/resources", "web") });
    const dev = resourceRoots({ packaged: false, resourcesPath: "x", appDir: join("C:/repo", "apps", "desktop") });
    expect(dev).toEqual({ resourcesDir: join("C:/repo"), webDistDir: join("C:/repo", "apps", "web", "dist") });

    const config = resolveDesktopConfig({ env: { TEAMBOT_HOME: "D:/tb", TEAMBOT_PORT: "9001" }, argv: [] });
    const env = engineEnv({ base: { PATH: "p", SKIP: undefined }, config, roots: dev, version: "5.0.0", engineModule: "@teambot/server" });
    expect(env).toEqual({
      PATH: "p", TEAMBOT_HOME: "D:/tb", TEAMBOT_PORT: "9001", TEAMBOT_RESOURCES_DIR: dev.resourcesDir, TEAMBOT_WEB_DIST: dev.webDistDir,
      TEAMBOT_HOST: "127.0.0.1", TEAMBOT_VERSION: "5.0.0", TEAMBOT_ENGINE_MODULE: "@teambot/server",
    });
    expect(engineEnv({ base: { TEAMBOT_RESOURCES_DIR: "E:/mine" }, config, roots: dev, version: "5", engineModule: "m" })["TEAMBOT_RESOURCES_DIR"]).toBe("E:/mine");
  });
});

describe("runEngineHost", () => {
  it("starts the server module, answers on /health, and stops it through the handle on engine.stop", async () => {
    const p = fakePort();
    const exit = vi.fn();
    let engine: FakeEngine | undefined;
    let seen: EngineStartOptions | undefined;
    const fixture = await import("./fixtures/fake-engine.ts");
    await runEngineHost({
      port: p.port,
      env: { TEAMBOT_ENGINE_MODULE: "fake", TEAMBOT_PORT: "0", TEAMBOT_HOME: "unused" },
      importModule: async () => ({
        startEngine: async (o: EngineStartOptions) => {
          seen = o;
          engine = await fixture.startEngine({ port: o.port ?? 0 });
          return { ok: true, engine: { url: engine.url, port: engine.port, stop: () => engine!.close() } };
        },
      }),
      exit,
    });
    expect(seen).toMatchObject({ launchedBy: "desktop", port: 0, home: "unused" });
    expect(p.sent).toEqual([{ type: "engine.started", url: engine!.url, port: engine!.port }]);
    await expect(createEngineClient({ baseUrl: engine!.url }).health()).resolves.toMatchObject({ ok: true });
    p.send({ type: "engine.stop" });
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    expect(seen!.signal!.aborted).toBe(true);
    await expect(createEngineClient({ baseUrl: engine!.url }).health(500)).resolves.toBeUndefined();
  });

  it("exits only after handle.stop() resolved (database closed)", async () => {
    const p = fakePort();
    const order: string[] = [];
    let finish: () => void = () => {};
    const stop = vi.fn(() => new Promise<void>((r) => (finish = () => (order.push("stopped"), r()))));
    await runEngineHost({
      port: p.port, env: {},
      importModule: async () => ({ startEngine: async () => ({ ok: true, engine: { url: "http://127.0.0.1:1", port: 1, stop } }) }),
      exit: (code) => void order.push(`exit ${code}`),
    });
    p.send({ type: "engine.stop" });
    p.send({ type: "engine.stop" });
    await new Promise((r) => setTimeout(r, 10));
    expect(order).toEqual([]);
    finish();
    await vi.waitFor(() => expect(order).toEqual(["stopped", "exit 0"]));
    expect(stop).toHaveBeenCalledOnce();
  });

  it("reports a refusal ({ ok: false, reason }) with its reason, and exits 1", async () => {
    const b = fakePort();
    const exitB = vi.fn();
    await runEngineHost({ port: b.port, env: {}, importModule: async () => ({ startEngine: async () => ({ ok: false, reason: "port-in-use", port: 8790 }) }), exit: exitB });
    expect(b.sent.at(-1)).toEqual({ type: "engine.failed", error: "engine refused to start: port-in-use (port 8790)", reason: "port-in-use", port: 8790 });
    expect(exitB).toHaveBeenCalledWith(1);
  });

  it("reports a module without startEngine, or a result that is no EngineStartResult, instead of pretending", async () => {
    const a = fakePort();
    const exitA = vi.fn();
    await runEngineHost({ port: a.port, env: {}, importModule: async () => ({ createApp: () => {}, start: () => {} }), exit: exitA });
    expect(a.sent).toEqual([{ type: "engine.failed", error: "@teambot/server exports no startEngine (exports: createApp, start)" }]);
    expect(exitA).toHaveBeenCalledWith(1);

    const b = fakePort();
    const exitB = vi.fn();
    await runEngineHost({ port: b.port, env: {}, importModule: async () => ({ startEngine: async () => ({ url: "x", close() {} }) }), exit: exitB });
    expect(b.sent).toEqual([{ type: "engine.failed", error: "@teambot/server startEngine returned no EngineStartResult" }]);
    expect(exitB).toHaveBeenCalledWith(1);
  });

  it("reports import and start failures and exits 1", async () => {
    const a = fakePort();
    const exitA = vi.fn();
    await runEngineHost({ port: a.port, env: { TEAMBOT_ENGINE_MODULE: "nope" }, importModule: async () => Promise.reject(new Error("not found")), exit: exitA });
    expect(a.sent).toEqual([{ type: "engine.failed", error: "cannot load nope: not found" }]);
    expect(exitA).toHaveBeenCalledWith(1);

    const b = fakePort();
    const exitB = vi.fn();
    await runEngineHost({ port: b.port, env: {}, importModule: async () => ({ startEngine: async () => Promise.reject(new Error("EADDRINUSE 8790")) }), exit: exitB });
    expect(b.sent.at(-1)).toEqual({ type: "engine.failed", error: "EADDRINUSE 8790" });
    expect(exitB).toHaveBeenCalledWith(1);
  });
});
