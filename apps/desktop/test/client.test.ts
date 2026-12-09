import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEngineClient, EngineHttpError } from "../src/index.ts";
import { startEngine, type FakeEngine } from "./fixtures/fake-engine.ts";
import { tempDirs } from "./temp-dirs.ts";

const tempHome = tempDirs("tb-desktop-client-");

describe("createEngineClient", () => {
  let engine: FakeEngine | undefined;
  const servers: { close(): void }[] = [];
  afterEach(async () => {
    await engine?.close();
    engine = undefined;
    for (const s of servers.splice(0)) s.close();
  });

  it("recognises a TeamBot engine by /health", async () => {
    engine = await startEngine();
    const client = createEngineClient({ baseUrl: engine.url });
    await expect(client.health()).resolves.toMatchObject({ ok: true, version: "fake-1" });
  });

  it("does not mistake another program on the port for the engine", async () => {
    const other = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "up" }));
    });
    await new Promise<void>((r) => other.listen(0, "127.0.0.1", () => r()));
    servers.push(other);
    const client = createEngineClient({ baseUrl: `http://127.0.0.1:${(other.address() as AddressInfo).port}` });
    await expect(client.health()).resolves.toBeUndefined();
    const nothing = createEngineClient({ baseUrl: "http://127.0.0.1:9" });
    await expect(nothing.health(500)).resolves.toBeUndefined();
  });

  it("gets the session token over loopback and uses it for stop-all, settings and agents", async () => {
    engine = await startEngine();
    const client = createEngineClient({ baseUrl: engine.url });
    await expect(client.token()).resolves.toBe(engine.token);
    const res = await client.stopAll();
    expect(res).toMatchObject({ ok: true, gateHalted: true, hostStopped: true, stoppedRuns: ["run_1"] });
    expect(engine.stopAllCalls).toBe(1);
    await expect(client.settings()).resolves.toMatchObject({ pcAccessHotkey: "Ctrl+Alt+Pause", locale: "nl" });
    await expect(client.agents()).resolves.toHaveLength(1);
    await expect(client.approvals()).resolves.toEqual([]);
  });

  it("speaks the v2 routes: resume-all, host, host/stop, presence and system/shutdown", async () => {
    engine = await startEngine();
    const client = createEngineClient({ baseUrl: engine.url });
    await expect(client.host()).resolves.toEqual({ state: "free", queue: [] });
    const stopped = await client.hostStop();
    expect(stopped).toMatchObject({ state: "free" });
    expect(stopped.stoppedUntil).toBeDefined();
    expect(engine.hostStopCalls).toBe(1);
    await client.resumeAll();
    expect(engine.resumeAllCalls).toBe(1);
    await expect(client.presence({ idleSeconds: 12, locked: false, shell: "desktop" })).resolves.toBe("pc");
    await expect(client.presence({ idleSeconds: 600, locked: true, shell: "desktop" })).resolves.toBe("away");
    expect(engine.presence).toEqual([{ idleSeconds: 12, locked: false, shell: "desktop" }, { idleSeconds: 600, locked: true, shell: "desktop" }]);
    await expect(client.shutdown()).resolves.toBe(true);
    expect(engine.shutdownCalls).toBe(1);
  });

  it("an engine without the shutdown route answers false, not an exception", async () => {
    const client = createEngineClient({ baseUrl: "http://127.0.0.1:9", fetch: async () => new Response("{}", { status: 404 }) });
    await expect(client.shutdown()).resolves.toBe(false);
    await expect(client.hostStop()).rejects.toBeInstanceOf(EngineHttpError);
  });

  it("refreshes a stale token once after 401 (the engine makes a new token at every start)", async () => {
    engine = await startEngine();
    let sessionCalls = 0;
    const realFetch = globalThis.fetch;
    const client = createEngineClient({
      baseUrl: engine.url,
      fetch: async (input, init) => {
        if (String(input).endsWith("/session")) {
          sessionCalls++;
          if (sessionCalls === 1) return new Response(JSON.stringify({ token: "stale-token-12345" }), { status: 200 });
        }
        return realFetch(input, init);
      },
    });
    await expect(client.stopAll()).resolves.toMatchObject({ ok: true });
    expect(sessionCalls).toBe(2);
  });

  it("falls back to <home>/session-token when /session is not available", async () => {
    const home = tempHome();
    writeFileSync(join(home, "session-token"), "file-token-abcdefgh\n");
    const client = createEngineClient({
      baseUrl: "http://127.0.0.1:9",
      home,
      fetch: async () => new Response("{}", { status: 404 }),
    });
    await expect(client.token()).resolves.toBe("file-token-abcdefgh");
  });

  it("throws EngineHttpError on a refused stop-all", async () => {
    const client = createEngineClient({ baseUrl: "http://127.0.0.1:9", fetch: async () => new Response("{}", { status: 503 }) });
    await expect(client.stopAll()).rejects.toBeInstanceOf(EngineHttpError);
  });
});
