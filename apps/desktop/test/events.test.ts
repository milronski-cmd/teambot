import { getEventListeners } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { abortableSleep } from "../src/engine/events.ts";
import { createEventStream, createSseParser, parseWireEvent, type SseMessage, type WireEvent } from "../src/index.ts";
import { startEngine, type FakeEngine } from "./fixtures/fake-engine.ts";

describe("abortableSleep", () => {
  it("leaves no abort listener behind (the stream sleeps between retries for as long as the engine is down)", async () => {
    const ctl = new AbortController();
    for (let i = 0; i < 20; i++) await abortableSleep(1, ctl.signal);
    expect(getEventListeners(ctl.signal, "abort")).toHaveLength(0);
    const pending = abortableSleep(60_000, ctl.signal);
    ctl.abort();
    await pending;
  });
});

describe("createSseParser", () => {
  it("handles CRLF split across chunks, multi-line data, comments, ids and retry", () => {
    const got: SseMessage[] = [];
    const p = createSseParser((m) => got.push(m));
    p.push("retry: 2000\r");
    p.push("\n\r\n: ping\r\n\r\nid: 7\r\ndata: {\"a\":");
    p.push("1}\r\n\r\nevent: x\ndata: one\ndata: two\n\n");
    p.push("data:no-space\n\n");
    p.end();
    expect(got).toEqual([
      { id: "7", data: "{\"a\":1}" },
      { id: "7", event: "x", data: "one\ntwo" },
      { id: "7", data: "no-space" },
    ]);
  });

  it("drops an oversized event whole and goes on with the next one (no unbounded buffer)", () => {
    const got: SseMessage[] = [];
    const overflows: number[] = [];
    const p = createSseParser((m) => got.push(m), { maxEventChars: 64, onOverflow: (n) => overflows.push(n) });
    p.push("data: small\n\n");
    p.push(`data: ${"x".repeat(40)}\n`);
    p.push(`data: ${"y".repeat(40)}\n\n`);
    p.push(`data: ${"z".repeat(50)}`);
    p.push(`${"z".repeat(50)}`);
    p.push(`${"z".repeat(50)}\ndata: still-the-big-one\n\ndata: after\n\n`);
    p.end();
    expect(got.map((m) => m.data)).toEqual(["small", "after"]);
    expect(overflows).toHaveLength(2);
  });

  it("parseWireEvent rejects non-events", () => {
    expect(parseWireEvent("{}")).toBeUndefined();
    expect(parseWireEvent("not json")).toBeUndefined();
    expect(parseWireEvent(JSON.stringify({ id: "e", seq: 1, type: "system", data: {} }))?.seq).toBe(1);
  });
});

describe("createEventStream (against the fake engine)", () => {
  let engine: FakeEngine;
  afterEach(async () => engine?.close());

  const until = async (cond: () => boolean, ms = 3_000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error("timeout");
      await new Promise((r) => setTimeout(r, 10));
    }
  };

  it("delivers wanted events only, and resumes from the last seq after a drop", async () => {
    engine = await startEngine();
    const got: WireEvent[] = [];
    const connects: boolean[] = [];
    const stream = createEventStream({
      baseUrl: engine.url,
      token: async () => engine.token,
      invalidateToken: () => {},
      types: new Set(["notification", "agent.status"]),
      onEvent: (e) => got.push(e),
      onConnected: ({ resumed }) => connects.push(resumed),
      backoffMs: [20],
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    });
    stream.start();
    await until(() => stream.connected());
    expect(engine.eventTypes).toBe("notification,agent.status");
    engine.publish("run.text", { delta: "a", messageId: "msg_1" });
    engine.publish("agent.status", { agentId: "agt_1", state: "working" });
    await until(() => got.length === 1);
    expect(got[0]!.type).toBe("agent.status");

    const port = engine.port;
    await engine.close();
    engine = await startEngine({ port });
    engine.publish("system", { level: "info", message: "x" });
    engine.publish("system", { level: "info", message: "y" });
    engine.publish("notification", { title: "t", body: "b", priority: "high", reason: "needs-you" });
    await until(() => got.length === 2, 5_000);
    expect(got[1]!.type).toBe("notification");
    expect(connects[0]).toBe(false);
    expect(connects.at(-1)).toBe(true);
    stream.close();
  });

  it("invalidates the token when the engine says 401", async () => {
    engine = await startEngine();
    let invalidated = 0;
    let tokens = 0;
    const stream = createEventStream({
      baseUrl: engine.url,
      token: async () => (tokens++ === 0 ? "stale-token-from-old-engine" : engine.token),
      invalidateToken: () => invalidated++,
      onEvent: () => {},
      backoffMs: [10],
    });
    stream.start();
    await until(() => stream.connected());
    expect(invalidated).toBe(1);
    stream.close();
  });
});
