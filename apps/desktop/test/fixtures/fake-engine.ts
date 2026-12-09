import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { HostControl, Presence, StopAllResult } from "@teambot/contracts";

/**
 * A stand-in for apps/server's startEngine: just enough of the HTTP API (health, session, stop-all, resume-all,
 * host, host/stop, presence, system/shutdown, events with ?types=, agents, approvals, settings, a dashboard page)
 * for the shell's tests and a manual Electron smoke run.
 */
export interface FakeEngine {
  url: string;
  port: number;
  token: string;
  stopAllCalls: number;
  resumeAllCalls: number;
  hostStopCalls: number;
  shutdownCalls: number;
  presence: Presence[];
  /** ?types= of the last events request. */
  eventTypes: string | undefined;
  host: HostControl;
  publish(type: string, data: unknown, extra?: Record<string, unknown>): void;
  close(): Promise<void>;
  /** Makes POST /stop-all hang (to test the kill fallback). */
  hangStopAll: boolean;
  /** Makes POST /host/stop answer 500 (to test the escalation). */
  failHostStop: boolean;
  settings: Record<string, unknown>;
  approvals: unknown[];
}

const AGENT = {
  id: "agt_fake1",
  slug: "pc-helper",
  name: "Pc-hulp",
  role: "helper",
  description: "",
  instructions: "",
  isChiefOfStaff: false,
  model: { primary: "local:test" },
  skills: [],
  access: {},
  autonomy: 1,
  budget: {},
  language: "nl",
  enabled: true,
  createdAt: "2026-12-09T00:00:00.000Z",
  updatedAt: "2026-12-09T00:00:00.000Z",
};

export async function startEngine(opts: { port?: number; host?: string; demo?: boolean } = {}): Promise<FakeEngine> {
  const token = "fake-session-token-0123456789";
  const started = Date.now();
  let seq = 0;
  const clients = new Set<ServerResponse>();
  const history: string[] = [];

  const engine: FakeEngine = {
    url: "",
    port: 0,
    token,
    stopAllCalls: 0,
    resumeAllCalls: 0,
    hostStopCalls: 0,
    shutdownCalls: 0,
    presence: [],
    eventTypes: undefined,
    host: { state: "free", queue: [] },
    hangStopAll: false,
    failHostStop: false,
    approvals: [],
    settings: { locale: "nl", theme: "system", providers: {}, routing: {}, notifications: { phone: false }, pcAccessHotkey: "Ctrl+Alt+Pause" },
    publish(type, data, extra = {}) {
      seq++;
      const e = JSON.stringify({ id: `evt_${seq}`, seq, at: new Date().toISOString(), type, data, ...extra });
      history.push(e);
      for (const c of clients) c.write(`id: ${seq}\ndata: ${e}\n\n`);
    },
    close: () =>
      new Promise<void>((resolve) => {
        for (const c of clients) c.end();
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };

  const authed = (req: IncomingMessage) => req.headers.authorization === `Bearer ${token}` || (req.headers.cookie ?? "").includes(`tb_session=${token}`);
  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const body = (req: IncomingMessage) =>
    new Promise<unknown>((resolve) => {
      let text = "";
      req.on("data", (c: Buffer) => (text += String(c)));
      req.on("end", () => {
        try {
          resolve(JSON.parse(text));
        } catch {
          resolve(undefined);
        }
      });
    });
  const setHost = (h: HostControl) => {
    engine.host = h;
    engine.publish("host.control", h);
  };

  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    if (p === "/api/v1/health") return json(res, 200, { ok: true, version: "fake-1", uptimeSec: Math.round((Date.now() - started) / 1000) });
    if (p === "/api/v1/session") return json(res, 200, { token });
    if (p === "/") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end("<!doctype html><title>Fake dashboard</title><h1>Fake TeamBot dashboard</h1>");
    }
    if (!authed(req)) return json(res, 401, { error: "unauthenticated" });
    if (p === "/api/v1/stop-all" && req.method === "POST") {
      engine.stopAllCalls++;
      if (engine.hangStopAll) return;
      if (engine.host.state !== "free") setHost({ state: "free", queue: [] });
      const result: StopAllResult = { ok: true, gateHalted: true, hostStopped: true, schedulerStopped: true, pausedTasks: [], stoppedRuns: ["run_1"], releasedComputers: [], errors: [] };
      return json(res, 200, result);
    }
    if (p === "/api/v1/resume-all" && req.method === "POST") {
      engine.resumeAllCalls++;
      return json(res, 200, { ok: true });
    }
    if (p === "/api/v1/host" && req.method === "GET") return json(res, 200, engine.host);
    if (p === "/api/v1/host/stop" && req.method === "POST") {
      engine.hostStopCalls++;
      if (engine.failHostStop) return json(res, 500, { error: "internal", message: "host driver failed" });
      setHost({ state: "free", queue: [], stoppedUntil: new Date(Date.now() + 10 * 60_000).toISOString() });
      return json(res, 200, engine.host);
    }
    if (p === "/api/v1/presence" && req.method === "POST") {
      void body(req).then((b) => {
        engine.presence.push(b as Presence);
        json(res, 200, { where: (b as Presence | undefined)?.locked ? "away" : "pc" });
      });
      return;
    }
    if (p === "/api/v1/system/shutdown" && req.method === "POST") {
      engine.shutdownCalls++;
      return json(res, 200, { ok: true });
    }
    if (p === "/api/v1/agents") return json(res, 200, [{ agent: AGENT, status: { agentId: AGENT.id, state: "idle", spentTodayUsd: 0 } }]);
    if (p === "/api/v1/approvals") return json(res, 200, engine.approvals);
    if (p === "/api/v1/settings") return json(res, 200, engine.settings);
    if (p === "/api/v1/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write("retry: 500\n\n");
      const since = Number(url.searchParams.get("since") ?? NaN);
      engine.eventTypes = url.searchParams.get("types") ?? undefined;
      if (Number.isInteger(since)) for (const e of history) if ((JSON.parse(e) as { seq: number }).seq > since) res.write(`id: ${(JSON.parse(e) as { seq: number }).seq}\ndata: ${e}\n\n`);
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    return json(res, 404, { error: "not-found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  engine.port = port;
  engine.url = `http://127.0.0.1:${port}`;

  if (opts.demo) {
    const at = () => new Date().toISOString();
    setTimeout(() => engine.publish("agent.status", { agentId: AGENT.id, state: "working", spentTodayUsd: 0 }, { agentId: AGENT.id }), 2_000);
    setTimeout(() => setHost({ agentId: AGENT.id, state: "in-use", since: at(), queue: [] }), 3_000);
    setTimeout(() => engine.publish("notification", { title: "Goedkeuring nodig", body: "Pc-hulp wil een programma installeren.", priority: "high", reason: "needs-you", link: "/approvals" }), 4_000);
    setTimeout(() => engine.publish("run.finished", { id: "run_1", agentId: AGENT.id, model: "local:test", status: "succeeded", startedAt: at() }, { agentId: AGENT.id, runId: "run_1" }), 12_000);
  }
  return engine;
}
