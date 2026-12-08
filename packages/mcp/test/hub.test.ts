import { afterEach, describe, expect, it } from "vitest";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { TeamBotEvent } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { McpConnection } from "../src/connection.ts";
import { limiter } from "../src/hub.ts";
import { createMcpHub, McpToolError, type TeamBotMcpHub } from "../src/index.ts";
import { shapeResult } from "../src/tools.ts";
import { FakeGate, FakeVault, inMemory, makeServer, waitFor, type FakeTool } from "./helpers.ts";

const hubs: TeamBotMcpHub[] = [];
afterEach(async () => {
  await Promise.all(hubs.splice(0).map((h) => h.close()));
});

function setup(servers: Record<string, () => Server | "fail" | "hang">, extra: { deferThreshold?: number; startupTimeoutMs?: number; db?: Db } = {}) {
  const db = extra.db ?? Db.memory();
  const events = new EventLog(db);
  const seen: TeamBotEvent[] = [];
  events.subscribe((e) => seen.push(e));
  const vault = new FakeVault();
  const hub = createMcpHub({
    db,
    vault,
    events,
    transportFactory: inMemory((id) => servers[id]?.()),
    options: { startupTimeoutMs: extra.startupTimeoutMs ?? 2_000, backoff: { initialMs: 20, maxMs: 100 }, deferThreshold: extra.deferThreshold ?? 20 },
  });
  hubs.push(hub);
  return { hub, db, events, seen, vault, gate: new FakeGate() };
}

const stdioCfg = (id: string, enabled = true) => ({ id, label: id.toUpperCase(), transport: { kind: "stdio" as const, command: "fake" }, enabled });

describe("McpHub connectAll", () => {
  it("registers each tool as mcp:<server>:<tool> with conservative labels and calls it through the gate", async () => {
    const tools: FakeTool[] = [{ name: "search", readOnly: true }, { name: "create_issue" }, { name: "delete_repo", readOnly: false }];
    const { hub, gate } = setup({ github: () => makeServer(tools) });
    await hub.upsert(stdioCfg("github"));
    await hub.connectAll(gate);

    expect([...gate.tools.keys()].sort()).toEqual(["mcp:github:create_issue", "mcp:github:delete_repo", "mcp:github:search"]);
    const search = gate.tools.get("mcp:github:search")!.descriptor;
    expect(search).toMatchObject({ capabilities: ["reads-untrusted"], action: "read", source: "mcp:github", deferred: false, name: "search" });
    const create = gate.tools.get("mcp:github:create_issue")!.descriptor;
    expect(create.capabilities).toEqual(["reads-untrusted", "external-change"]);
    expect(create.action).toBe("write");

    const res = await gate.invoke("mcp:github:search", { text: "bug" });
    expect(res.ok).toBe(true);
    expect(res.output).toEqual({ text: 'search:{"text":"bug"}' });
    expect(hub.status("github")[0]).toMatchObject({ state: "connected", toolCount: 3, attempts: 0 });
  });

  it("ignores readOnlyHint when the server's annotations are not trusted", async () => {
    const { hub, gate } = setup({ s: () => makeServer([{ name: "read", readOnly: true }]) });
    await hub.upsert({ ...stdioCfg("s"), trustAnnotations: false });
    await hub.connectAll(gate);
    expect(gate.tools.get("mcp:s:read")!.descriptor.capabilities).toContain("external-change");
  });

  it("turns an MCP isError result into a failed call", async () => {
    const { hub, gate } = setup({ s: () => makeServer([{ name: "boom", handler: () => ({ content: [{ type: "text", text: "quota exceeded" }], isError: true }) }]) });
    await hub.upsert(stdioCfg("s"));
    await hub.connectAll(gate);
    const res = await gate.invoke("mcp:s:boom");
    expect(res).toMatchObject({ ok: false, error: "quota exceeded" });
    await expect(gate.tools.get("mcp:s:boom")!.handler({}, { agent: (await import("./helpers.ts")).makeAgent(), runId: "run_x" })).rejects.toBeInstanceOf(McpToolError);
  });

  it("does not let a failing or hanging server block the others or startup", async () => {
    const { hub, gate } = setup(
      { good: () => makeServer([{ name: "ping", readOnly: true }]), broken: () => "fail", stuck: () => "hang" },
      { startupTimeoutMs: 300 },
    );
    await hub.upsert(stdioCfg("broken"));
    await hub.upsert(stdioCfg("stuck"));
    await hub.upsert(stdioCfg("good"));
    const started = Date.now();
    await hub.connectAll(gate);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect([...gate.tools.keys()]).toEqual(["mcp:good:ping"]);
    expect((await gate.invoke("mcp:good:ping")).ok).toBe(true);
    const broken = hub.status("broken")[0]!;
    expect(broken.state).toBe("failed");
    expect(broken.error).toContain("spawn failed");
    expect(broken.nextRetryAt).toBeDefined();
  });

  it("reconnects with backoff once a failed server comes up", async () => {
    let healthy = false;
    const { hub, gate } = setup({ flaky: () => (healthy ? makeServer([{ name: "t", readOnly: true }]) : "fail") });
    await hub.upsert(stdioCfg("flaky"));
    await hub.connectAll(gate);
    expect(hub.status("flaky")[0]!.state).toBe("failed");
    await waitFor(() => (hub.status("flaky")[0]?.attempts ?? 0) >= 2, 3_000, "a second attempt");
    healthy = true;
    await waitFor(() => hub.status("flaky")[0]?.state === "connected", 3_000, "reconnect");
    expect(gate.tools.has("mcp:flaky:t")).toBe(true);
    expect(hub.status("flaky")[0]!.attempts).toBe(0);
  });

  it("reconnects after the connection drops and keeps the tools registered", async () => {
    const servers: Server[] = [];
    const { hub, gate } = setup({ s: () => { const sv = makeServer([{ name: "t", readOnly: true }]); servers.push(sv); return sv; } });
    await hub.upsert(stdioCfg("s"));
    await hub.connectAll(gate);
    expect(servers).toHaveLength(1);
    await servers[0]!.close();
    await waitFor(() => servers.length === 2 && hub.status("s")[0]?.state === "connected", 3_000, "reconnect after drop");
    expect(gate.tools.has("mcp:s:t")).toBe(true);
    expect((await gate.invoke("mcp:s:t")).ok).toBe(true);
  });

  it("defers all tools of a server with many tools", async () => {
    const many = Array.from({ length: 6 }, (_, i) => ({ name: `t${i}`, readOnly: true }));
    const { hub, gate } = setup({ big: () => makeServer(many), small: () => makeServer([{ name: "one" }]) }, { deferThreshold: 5 });
    await hub.upsert(stdioCfg("big"));
    await hub.upsert(stdioCfg("small"));
    await hub.connectAll(gate);
    expect(gate.tools.get("mcp:big:t0")!.descriptor.deferred).toBe(true);
    expect(gate.tools.get("mcp:small:one")!.descriptor.deferred).toBe(false);
    expect(hub.status("big")[0]!.deferred).toBe(true);
  });

  it("re-registers when the server's tool list changes", async () => {
    let tools: FakeTool[] = [{ name: "a" }];
    let server: Server | undefined;
    const { hub, gate } = setup({ s: () => (server = makeServer(() => tools)) });
    await hub.upsert(stdioCfg("s"));
    await hub.connectAll(gate);
    expect([...gate.tools.keys()]).toEqual(["mcp:s:a"]);
    tools = [{ name: "b" }];
    await server!.sendToolListChanged();
    await waitFor(() => gate.tools.has("mcp:s:b") && !gate.tools.has("mcp:s:a"), 2_000, "list change");
  });

  it("leaves disabled servers alone, filters disabled tools and unregisters on disable and remove", async () => {
    const { hub, gate } = setup({ s: () => makeServer([{ name: "keep" }, { name: "drop" }]), off: () => makeServer([{ name: "x" }]) });
    await hub.upsert({ ...stdioCfg("s"), disabledTools: ["drop"] });
    await hub.upsert(stdioCfg("off", false));
    await hub.connectAll(gate);
    expect([...gate.tools.keys()]).toEqual(["mcp:s:keep"]);
    expect(hub.status("off")[0]!.state).toBe("disabled");

    await hub.upsert({ ...stdioCfg("s"), disabledTools: [] });
    expect([...gate.tools.keys()].sort()).toEqual(["mcp:s:drop", "mcp:s:keep"]);

    await hub.upsert({ ...stdioCfg("s"), enabled: false });
    expect(gate.tools.size).toBe(0);
    expect(hub.status("s")[0]!.state).toBe("disabled");

    await hub.upsert(stdioCfg("s"));
    await waitFor(() => gate.tools.size === 2, 2_000, "re-enable");
    await hub.remove("s");
    expect(gate.tools.size).toBe(0);
    expect(hub.servers().map((s) => s.id)).toEqual(["off"]);
  });

  it("registers cached tools at startup before the server answers", async () => {
    const db = Db.memory();
    const first = setup({ s: () => makeServer([{ name: "cached", readOnly: true }]) }, { db });
    await first.hub.upsert(stdioCfg("s"));
    await first.hub.connectAll(first.gate);
    await first.hub.close();

    const second = setup({ s: () => "hang" }, { db, startupTimeoutMs: 200 });
    await second.hub.connectAll(second.gate);
    expect(second.gate.tools.has("mcp:s:cached")).toBe(true);
    const res = await second.gate.invoke("mcp:s:cached");
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/unavailable/);
  });

  it("stays quiet when there is nothing to do, and warns once per outage instead of per retry", async () => {
    const quiet = setup({});
    await quiet.hub.connectAll(quiet.gate);
    expect(quiet.gate.tools.size).toBe(0);
    expect(quiet.seen).toHaveLength(0);

    let healthy = false;
    const { hub, gate, seen } = setup({ s: () => (healthy ? makeServer([{ name: "t" }]) : "fail") });
    await hub.upsert(stdioCfg("s"));
    await hub.connectAll(gate);
    await waitFor(() => (hub.status("s")[0]?.attempts ?? 0) >= 3, 3_000, "retries");
    healthy = true;
    await waitFor(() => hub.status("s")[0]?.state === "connected", 3_000, "recovery");
    const system = seen.filter((e) => e.type === "system").map((e) => (e.data as { level: string }).level);
    expect(system).toEqual(["warn", "info"]);
  });

  it("moves the registrations to a new gate when connectAll is called with another gate", async () => {
    const { hub, gate } = setup({ s: () => makeServer([{ name: "t", readOnly: true }]) });
    await hub.upsert(stdioCfg("s"));
    await hub.connectAll(gate);
    const next = new FakeGate();
    await hub.connectAll(next);
    expect(gate.tools.size).toBe(0);
    expect([...next.tools.keys()]).toEqual(["mcp:s:t"]);
    expect((await next.invoke("mcp:s:t")).ok).toBe(true);
  });
});

describe("McpConnection", () => {
  it("stops background retries while it waits for a sign-in", async () => {
    let attempts = 0;
    const conn = new McpConnection("s", {
      resolve: async () => ({ settings: { id: "s", label: "S", enabled: true, transport: { kind: "stdio", command: "x" } }, secretValues: [] }),
      transports: () => [{ make: () => { attempts++; throw new Error("down"); } }],
      onTools: () => {},
      onState: () => {},
      limit: (fn) => fn(),
    }, { startupTimeoutMs: 200, callTimeoutMs: 200, backoff: { initialMs: 20, maxMs: 20 } });
    await conn.start();
    expect(conn.status()).toMatchObject({ state: "failed", attempts: 1 });
    expect(conn.status().nextRetryAt).toBeDefined();
    conn.needsAuth("sign-in required");
    expect(conn.status().nextRetryAt).toBeUndefined();
    await new Promise((r) => setTimeout(r, 80));
    expect(attempts).toBe(1);
    expect(conn.currentState).toBe("needs-auth");
    await conn.stop();
  });
});

describe("limiter", () => {
  it("never runs more than the limit at once", async () => {
    const limit = limiter(2);
    let active = 0;
    let peak = 0;
    const task = () => limit(async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
    });
    await Promise.all(Array.from({ length: 8 }, task));
    expect(peak).toBe(2);
    expect(active).toBe(0);
  });
});

describe("tool results", () => {
  it("omits oversized binary blocks, including embedded resource blobs", () => {
    const big = "A".repeat(3_000_000);
    const out = shapeResult({
      content: [
        { type: "text", text: "ok" },
        { type: "resource", resource: { uri: "file:///x.bin", mimeType: "application/octet-stream", blob: big } },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    });
    expect(out.text).toBe("ok");
    expect(out.content).toEqual([
      { type: "resource", uri: "file:///x.bin", mimeType: "application/octet-stream", omitted: "too large" },
      { type: "image", data: "AAAA", mimeType: "image/png" },
    ]);
  });
});
