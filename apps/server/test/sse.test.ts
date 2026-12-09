import { afterEach, describe, expect, it } from "vitest";
import type { EventBus, Frame, TeamBotEvent } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createApp } from "../src/app.ts";
import { MJPEG_BOUNDARY, mjpegResponse } from "../src/mjpeg.ts";
import { resumeSeq, typeFilter } from "../src/sse.ts";
import { makeApp, pairPhone, readSse, TOKEN, type TestApp } from "./helpers.ts";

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
    forRun: (id) => inner.forRun(id),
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

function busApp(bus: EventBus, opts: { heartbeatMs?: number; maxQueue?: number; shutdownSignal?: AbortSignal; maxStreams?: number } = {}) {
  const app = createApp({
    services: { bus },
    sessionToken: TOKEN,
    remoteAddress: () => "127.0.0.1",
    ...(opts.maxStreams ? { maxStreamsPerPrincipal: opts.maxStreams } : {}),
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

describe("typeFilter", () => {
  it("matches exact types and prefixes ending in a dot; empty means everything", () => {
    const f = typeFilter("approval.requested, run.")!;
    expect(f({ type: "approval.requested" } as TeamBotEvent)).toBe(true);
    expect(f({ type: "run.text" } as TeamBotEvent)).toBe(true);
    expect(f({ type: "approval.resolved" } as TeamBotEvent)).toBe(false);
    expect(f({ type: "runtime" } as unknown as TeamBotEvent)).toBe(false);
    expect(typeFilter(" , ")).toBeUndefined();
    expect(typeFilter(undefined)).toBeUndefined();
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

  it("keeps seq order when a subscriber publishes while an event is being delivered", async () => {
    const bus = new EventLog(Db.memory());
    bus.subscribe((e) => {
      if (e.type === "system" && e.data.message === "outer") bus.publish(sys("inner"));
    });
    const get = busApp(bus);
    const res = await get(`${P}/events`);
    setTimeout(() => bus.publish(sys("outer")), 20);
    const { frames, cancel } = await readSse(res, 2);
    await cancel();
    const events = frames.filter((f) => f.data).map((f) => JSON.parse(f.data!) as TeamBotEvent);
    expect(events.map((e) => (e.type === "system" ? e.data.message : e.type))).toEqual(["outer", "inner"]);
    expect(events[0]!.seq).toBeLessThan(events[1]!.seq);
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

  it("?types filters both the replay and the live stream", async () => {
    const bus = new EventLog(Db.memory());
    bus.publish(sys("old"));
    bus.publish({ type: "agent.status", agentId: "agt_a", data: { agentId: "agt_a", state: "idle", spentTodayUsd: 0 } });
    const get = busApp(bus);
    const res = await get(`${P}/events?since=0&types=run.,agent.status`);
    setTimeout(() => {
      bus.publish(sys("live"));
      bus.publish({ type: "run.text", runId: "run_b", data: { delta: "b", messageId: "msg_b" } });
    }, 20);
    const { frames, cancel } = await readSse(res, 2);
    await cancel();
    const types = frames.filter((f) => f.data).map((f) => (JSON.parse(f.data!) as TeamBotEvent).type);
    expect(types).toEqual(["agent.status", "run.text"]);
  });

  it("caps open streams per principal and frees the slot when a stream ends", async () => {
    const bus = new EventLog(Db.memory());
    const get = busApp(bus, { maxStreams: 2 });
    const a = await get(`${P}/events`);
    const b = await get(`${P}/events`);
    const c = await get(`${P}/events`);
    expect(c.status).toBe(429);
    expect(await c.json()).toMatchObject({ error: "too-many-streams" });
    await a.body!.cancel();
    await new Promise((r) => setTimeout(r, 30));
    const d = await get(`${P}/events`);
    expect(d.status).toBe(200);
    await b.body!.cancel();
    await d.body!.cancel();
  });

  it("rejects an invalid since or types query", async () => {
    const get = busApp(new EventLog(Db.memory()));
    expect((await get(`${P}/events?since=abc`)).status).toBe(400);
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

describe("live views (MJPEG)", () => {
  const readParts = async (res: Response, count: number) => {
    const reader = res.body!.getReader();
    let text = "";
    while ((text.match(new RegExp(`--${MJPEG_BOUNDARY}`, "g")) ?? []).length < count) {
      const r = await reader.read();
      if (r.done) break;
      text += new TextDecoder("latin1").decode(r.value);
    }
    await reader.cancel();
    return text;
  };

  it("streams an agent's computer as multipart JPEG frames for <img src>", async () => {
    t = makeApp();
    const res = await t.req(`${P}/computers/agt_demo_seo/live`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(`multipart/x-mixed-replace; boundary=${MJPEG_BOUNDARY}`);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const text = await readParts(res, 1);
    expect(text).toContain("Content-Type: image/jpeg");
  });

  it("accepts ?access_token, and the login station view is local only", async () => {
    t = makeApp();
    const viaQuery = await t.anon(`${P}/computers/agt_demo_seo/live?access_token=${TOKEN}`);
    expect(viaQuery.status).toBe(200);
    await viaQuery.body!.cancel();
    expect((await t.anon(`${P}/computers/agt_demo_seo/live`)).status).toBe(401);
    const { token } = await pairPhone(t);
    const phoneView = await t.anon(`${P}/computers/agt_demo_seo/live`, { headers: { authorization: `Bearer ${token}` } });
    expect(phoneView.status).toBe(200);
    await phoneView.body!.cancel();
    expect((await t.anon(`${P}/logins/lgn_demo_wp/station/live`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(403);
    const local = await t.req(`${P}/logins/lgn_demo_wp/station/live`);
    expect(local.status).toBe(200);
    await local.body!.cancel();
  });

  it("answers 503 without a computer service", async () => {
    const app = createApp({ services: { bus: new EventLog(Db.memory()) }, sessionToken: TOKEN, remoteAddress: () => "127.0.0.1" });
    const res = await app.request(`http://127.0.0.1${P}/computers/agt_x/live`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(res.status).toBe(503);
  });

  it("stops the source when the client goes away or the engine shuts down, and ends when the source ends", async () => {
    const seen: AbortSignal[] = [];
    const closed: string[] = [];
    const frame: Frame = { data: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), mime: "image/jpeg", width: 1, height: 1, at: 0 };
    async function* forever(signal: AbortSignal) {
      seen.push(signal);
      while (!signal.aborted) {
        yield frame;
        await new Promise((r) => setTimeout(r, 5));
      }
    }
    const shutdown = new AbortController();
    const a = mjpegResponse(forever, { signals: [shutdown.signal], onClose: () => closed.push("a") });
    const reader = a.body!.getReader();
    await reader.read();
    shutdown.abort();
    for (;;) if ((await reader.read()).done) break;
    expect(seen[0]!.aborted).toBe(true);
    expect(closed).toEqual(["a"]);

    const b = mjpegResponse(forever, { onClose: () => closed.push("b") });
    const rb = b.body!.getReader();
    await rb.read();
    await rb.cancel();
    expect(seen[1]!.aborted).toBe(true);
    expect(closed).toEqual(["a", "b"]);

    async function* two() {
      yield frame;
      yield frame;
    }
    const text = await new Response(mjpegResponse(two, { onClose: () => closed.push("c") }).body).text();
    expect(text.split(`--${MJPEG_BOUNDARY}`)).toHaveLength(3);
    expect(closed).toEqual(["a", "b", "c"]);
  });

  it("a source that refuses (unknown agent) fails before the response starts and frees its slot", () => {
    const closed: string[] = [];
    const refuse = (): AsyncIterable<Frame> => {
      throw Object.assign(new Error("unknown agent agt_x"), { status: 404, code: "unknown-agent" });
    };
    expect(() => mjpegResponse(refuse, { onClose: () => closed.push("slot") })).toThrow("unknown agent");
    expect(closed).toEqual(["slot"]);
  });
});
