import { afterEach, describe, expect, it } from "vitest";
import type { EventBus, TeamBotEvent } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createApp } from "../src/app.ts";
import { resumeSeq } from "../src/sse.ts";
import { makeApp, readSse, TOKEN, type TestApp } from "./helpers.ts";

let t: TestApp;
afterEach(() => t?.fakes.close());
const P = "/api/v1";
const sys = (message: string) => ({ type: "system" as const, data: { level: "info" as const, message } });

/** EventBus wrapper that counts live subscriptions. */
function countingBus(inner: EventBus): EventBus & { active: () => number } {
  let n = 0;
  return {
    publish: (e) => inner.publish(e),
    since: (s, l) => inner.since(s, l),
    lastSeq: () => inner.lastSeq(),
    subscribe(h, f) {
      n++;
      const off = inner.subscribe(h, f);
      return () => {
        n--;
        off();
      };
    },
    active: () => n,
  };
}

function busApp(bus: EventBus, opts: { heartbeatMs?: number; maxQueue?: number; shutdownSignal?: AbortSignal } = {}) {
  const app = createApp({
    services: { bus },
    sessionToken: TOKEN,
    remoteAddress: () => "127.0.0.1",
    stream: { heartbeatMs: opts.heartbeatMs ?? 5_000, ...(opts.maxQueue ? { maxQueue: opts.maxQueue } : {}) },
    ...(opts.shutdownSignal ? { shutdownSignal: opts.shutdownSignal } : {}),
  });
  return (path: string, headers: Record<string, string> = {}) => app.request(`http://127.0.0.1${path}`, { headers: { authorization: `Bearer ${TOKEN}`, ...headers } });
}

describe("resumeSeq", () => {
  it("prefers Last-Event-ID, then ?since, else live-only; never beyond the log", () => {
    expect(resumeSeq("7", "2", 10)).toBe(7);
    expect(resumeSeq(undefined, "2", 10)).toBe(2);
    expect(resumeSeq(undefined, undefined, 10)).toBe(10);
    expect(resumeSeq("abc", "3", 10)).toBe(3);
    expect(resumeSeq(undefined, "99", 10)).toBe(10);
    expect(resumeSeq(undefined, "-1", 10)).toBe(10);
  });
});

describe("GET /events", () => {
  it("replays the durable log after ?since, then streams live events in seq order", async () => {
    const bus = new EventLog(Db.memory());
    for (let i = 1; i <= 3; i++) bus.publish(sys(`old ${i}`));
    const get = busApp(bus);
    const res = await get(`${P}/events?since=1`);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    setTimeout(() => bus.publish(sys("live 4")), 20);
    const { frames, cancel } = await readSse(res, 3);
    await cancel();
    expect(frames[0]?.retry).toBeDefined();
    const events = frames.filter((f) => f.data).map((f) => JSON.parse(f.data!) as TeamBotEvent);
    expect(events.map((e) => e.seq)).toEqual([2, 3, 4]);
    expect(frames.filter((f) => f.data).map((f) => f.id)).toEqual(["2", "3", "4"]);
    expect(events[2]).toMatchObject({ type: "system", data: { message: "live 4" } });
  });

  it("resumes from Last-Event-ID (EventSource reconnect) over ?since", async () => {
    const bus = new EventLog(Db.memory());
    for (let i = 1; i <= 5; i++) bus.publish(sys(`e${i}`));
    const get = busApp(bus);
    const { frames, cancel } = await readSse(await get(`${P}/events?since=0`, { "last-event-id": "3" }), 2);
    await cancel();
    expect(frames.filter((f) => f.data).map((f) => f.id)).toEqual(["4", "5"]);
  });

  it("without since it only streams new events, including unpersisted text deltas", async () => {
    const bus = new EventLog(Db.memory());
    bus.publish(sys("before"));
    const get = busApp(bus);
    const res = await get(`${P}/events`);
    setTimeout(() => bus.publish({ type: "run.text", runId: "run_x", data: { delta: "Hoi", messageId: "msg_x" } }), 20);
    const { frames, cancel } = await readSse(res, 1);
    await cancel();
    const data = frames.filter((f) => f.data).map((f) => JSON.parse(f.data!) as TeamBotEvent);
    expect(data.map((e) => e.type)).toEqual(["run.text"]);
  });

  it("pages through a long backlog without gaps", async () => {
    const bus = new EventLog(Db.memory());
    for (let i = 1; i <= 1203; i++) bus.publish(sys(`e${i}`));
    const get = busApp(bus);
    const { frames, cancel } = await readSse(await get(`${P}/events?since=0`), 1203, 5000);
    await cancel();
    const ids = frames.filter((f) => f.data).map((f) => Number(f.id));
    expect(ids).toHaveLength(1203);
    expect(ids.every((id, i) => id === i + 1)).toBe(true);
  });

  it("sends heartbeats while idle", async () => {
    const bus = new EventLog(Db.memory());
    const get = busApp(bus, { heartbeatMs: 20 });
    const res = await get(`${P}/events`);
    const { frames, cancel } = await readSse(res, 1, 120);
    await cancel();
    expect(frames.filter((f) => f.comment === "ping").length).toBeGreaterThanOrEqual(2);
  });

  it("unsubscribes when the client disconnects and on shutdown", async () => {
    const bus = countingBus(new EventLog(Db.memory()));
    const shutdown = new AbortController();
    const get = busApp(bus, { heartbeatMs: 20, shutdownSignal: shutdown.signal });
    const a = await readSse(await get(`${P}/events`), 0, 30);
    const res2 = await get(`${P}/events`);
    await new Promise((r) => setTimeout(r, 10));
    expect(bus.active()).toBe(2);
    await a.cancel();
    await new Promise((r) => setTimeout(r, 60));
    expect(bus.active()).toBe(1);
    shutdown.abort();
    const reader = res2.body!.getReader();
    for (;;) if ((await reader.read()).done) break;
    expect(bus.active()).toBe(0);
  });

  it("closes a stream whose client cannot keep up, so it resumes from the log instead of growing memory", async () => {
    const bus = countingBus(new EventLog(Db.memory()));
    const get = busApp(bus, { maxQueue: 5 });
    const res = await get(`${P}/events`);
    await new Promise((r) => setTimeout(r, 10));
    for (let i = 0; i < 50; i++) bus.publish(sys(`burst ${i}`));
    const reader = res.body!.getReader();
    let text = "";
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      text += new TextDecoder().decode(r.value);
    }
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1]));
    expect(ids.length).toBeLessThan(50);
    expect(bus.active()).toBe(0);
    const resumed = await readSse(await get(`${P}/events`, { "last-event-id": String(ids.at(-1)) }), 50 - ids.length);
    await resumed.cancel();
    expect(resumed.frames.filter((f) => f.data)).toHaveLength(50 - ids.length);
  });

  it("accepts ?access_token only on the event stream (EventSource cannot set headers)", async () => {
    t = makeApp();
    const ok = await t.anon(`${P}/events?access_token=${TOKEN}`);
    expect(ok.status).toBe(200);
    await ok.body?.cancel();
    expect((await t.anon(`${P}/agents?access_token=${TOKEN}`)).status).toBe(401);
  });

  it("streams fake engine activity: a chat produces run events for the dashboard", async () => {
    t = makeApp();
    const res = await t.req(`${P}/events`);
    setTimeout(() => void t.req(`${P}/chat`, { method: "POST", json: { text: "Status?" } }), 20);
    const { frames, cancel } = await readSse(res, 4);
    await cancel();
    const types = frames.filter((f) => f.data).map((f) => (JSON.parse(f.data!) as TeamBotEvent).type);
    expect(types).toContain("run.started");
    expect(types).toContain("message.created");
  });
});
