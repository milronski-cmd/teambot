import { describe, expect, it, vi } from "vitest";
import type { TeamBotEvent } from "@teambot/contracts";
import { createSseParser, type SseMessage } from "../src/live/sse-parser.ts";
import { createSseEvents, type ConnectionState } from "../src/live/events.ts";

describe("createSseParser", () => {
  it("handles lines split across chunks and mixed line endings", () => {
    const got: SseMessage[] = [];
    const p = createSseParser((m) => got.push(m));
    p.push("id: 7\r");
    p.push("\nevent: tb\rdata: {\"a\"");
    p.push(":1}\n\n: comment\ndata: one\ndata: two\n");
    p.push("\n");
    expect(got).toEqual([
      { event: "tb", data: '{"a":1}', id: "7" },
      { event: "message", data: "one\ntwo", id: "7" },
    ]);
  });

  it("does not dispatch an event without data", () => {
    const got: SseMessage[] = [];
    const p = createSseParser((m) => got.push(m));
    p.push("event: ping\n\n");
    p.end();
    expect(got).toEqual([]);
  });
});

const status = (seq: number, state = "working"): TeamBotEvent =>
  ({ id: `evt_${seq}`, seq, at: "2026-12-09T08:00:00.000Z", type: "agent.status", agentId: "agt_a", data: { agentId: "agt_a", state, spentTodayUsd: 0 } }) as TeamBotEvent;

function sseResponse(events: unknown[], { close = true } = {}): Response {
  const text = events.map((e) => `id: ${(e as { seq: number }).seq}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(text));
      if (close) c.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("createSseEvents", () => {
  it("resumes from the last seq, drops duplicates and invalid events, and signals a resync", async () => {
    const urls: string[] = [];
    const headers: Record<string, string>[] = [];
    let call = 0;
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      urls.push(url);
      headers.push(init?.headers as Record<string, string>);
      call++;
      if (call === 1) return sseResponse([status(1), status(2), { nope: true }]);
      if (call === 2) return sseResponse([status(2), status(3, "idle")], { close: false });
      return new Promise<Response>(() => {});
    });
    const sleeps: number[] = [];
    const live = createSseEvents({
      baseUrl: "http://x",
      token: "tok",
      fetch: fetch as unknown as typeof globalThis.fetch,
      minRetryMs: 10,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const seen: number[] = [];
    const states: ConnectionState[] = [];
    const resync = vi.fn();
    live.subscribe((e) => seen.push(e.seq));
    live.onState((s) => states.push(s));
    live.onResync(resync);
    live.start();
    await vi.waitFor(() => expect(seen).toEqual([1, 2, 3]));
    expect(urls).toEqual(["http://x/api/v1/events", "http://x/api/v1/events?since=2"]);
    expect(headers[0]!.authorization).toBe("Bearer tok");
    // "connected" once the live-only stream is up (refetch what may have changed before), then "reconnected" after the gap.
    expect(resync.mock.calls.map((c) => c[0])).toEqual(["connected", "reconnected"]);
    expect(sleeps).toEqual([10]);
    expect(live.lastSeq()).toBe(3);
    expect(states).toContain("live");
    expect(states).toContain("reconnecting");
    live.stop();
    expect(live.state()).toBe("stopped");
  });

  it("backs off exponentially while the server is down, capped at maxRetryMs", async () => {
    const sleeps: number[] = [];
    const fetch = vi.fn(async () => new Response("nope", { status: 503 }));
    const live = createSseEvents({
      fetch: fetch as unknown as typeof globalThis.fetch,
      minRetryMs: 100,
      maxRetryMs: 500,
      sleep: (ms) => {
        sleeps.push(ms);
        return new Promise<void>((r) => setTimeout(r, 0));
      },
    });
    live.start();
    await vi.waitFor(() => expect(sleeps.length).toBeGreaterThanOrEqual(5));
    live.stop();
    expect(sleeps.slice(0, 5)).toEqual([100, 200, 400, 500, 500]);
    for (const [url] of fetch.mock.calls as unknown as [string][]) expect(url).toBe("/api/v1/events");
  });

  it("starts after a given seq when resuming a previous session", async () => {
    const fetch = vi.fn(async () => new Promise<Response>(() => {}));
    const live = createSseEvents({ since: 41, fetch: fetch as unknown as typeof globalThis.fetch });
    live.start();
    live.start();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe("/api/v1/events?since=41");
    live.stop();
  });

  it("asks the server for only the wanted types and drops other types the stream still sends", async () => {
    const fetch = vi.fn(async () => sseResponse([status(1), { ...status(2), type: "system", agentId: undefined, data: { level: "info", message: "x" } }], { close: false }));
    const live = createSseEvents({ types: ["agent.status"], fetch: fetch as unknown as typeof globalThis.fetch });
    const seen: string[] = [];
    live.subscribe((e) => seen.push(e.type));
    live.start();
    await vi.waitFor(() => expect(live.lastSeq()).toBe(2));
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe("/api/v1/events?types=agent.status");
    expect(seen).toEqual(["agent.status"]);
    live.stop();
  });

  it("sends the token as a bearer header and keeps it out of the URL", async () => {
    const fetch = vi.fn(async () => new Promise<Response>(() => {}));
    const live = createSseEvents({ token: "tok", fetch: fetch as unknown as typeof globalThis.fetch });
    live.start();
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/v1/events");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    live.stop();
  });
});
