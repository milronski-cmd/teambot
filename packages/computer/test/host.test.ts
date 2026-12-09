import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditLog, HostControl } from "@teambot/contracts";
import { HostController, type HostControllerOptions } from "../src/host/control.ts";
import { CUA_ENV, cuaMcpCommand, cuaServeCommand, cuaSocketPath, findCuaDriver } from "../src/host/cua.ts";
import type { HostDriver } from "../src/host/driver.ts";
import { lineProbe, windowsIdleProbe } from "../src/host/idle.ts";
import { StdioMcpClient } from "../src/host/mcp-client.ts";
import { PresenceTracker } from "../src/host/presence.ts";
import { createComputerService } from "../src/service.ts";
import type { ComputerDeps, ComputerServiceExt } from "../src/types.ts";
import { agent, ctxFor, eventBus, FakeApprovals, FakeLauncher, FakeVault, tempHome } from "./fakes.ts";

const FAKE_DRIVER = fileURLToPath(new URL("./fixtures/fake-cua-driver.mjs", import.meta.url));
const FAKE_PROBE = fileURLToPath(new URL("./fixtures/fake-idle-probe.mjs", import.meta.url));
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("cua-driver commands", () => {
  it("finds the driver where its installer puts it on Windows, or via CUA_DRIVER_PATH", () => {
    const installed = "C:\\Users\\u\\.cua-driver\\packages\\current\\cua-driver.exe";
    const d = { platform: "win32" as const, env: { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }, home: "C:\\Users\\u", exists: (p: string) => p === installed };
    expect(findCuaDriver(d)).toBe(installed);
    expect(findCuaDriver({ ...d, exists: () => false })).toBeUndefined();
    expect(findCuaDriver({ ...d, env: { CUA_DRIVER_PATH: "D:\\cua.exe" }, exists: (p) => p === "D:\\cua.exe" })).toBe("D:\\cua.exe");
    expect(findCuaDriver({ ...d, env: { CUA_DRIVER_PATH: "D:\\missing.exe" } })).toBeUndefined();
  });

  it("builds the private daemon and MCP proxy commands", () => {
    const socket = cuaSocketPath("win32", 42);
    expect(socket).toBe("\\\\.\\pipe\\teambot-cua-42");
    const serve = cuaServeCommand("cua.exe", socket, "C:\\t\\driver.pid");
    expect(serve.args).toEqual(["serve", "--embedded", "--socket", socket, "--pid-file", "C:\\t\\driver.pid", "--permission-mode", "standard"]);
    expect(serve.env).toMatchObject({ ...CUA_ENV, CUA_DRIVER_EMBEDDED: "1", CUA_DRIVER_PARENT_LIVENESS_STDIN: "1" });
    expect(serve.env["CUA_DRIVER_RS_TELEMETRY_ENABLED"]).toBe("false");
    const mcp = cuaMcpCommand("cua.exe", socket);
    expect(mcp.args).toEqual(["mcp", "--embedded", "--socket", socket]);
    expect(cuaSocketPath("linux", 7, "/tmp")).toMatch(/teambot-cua-7\.sock$/);
  });
});

describe("StdioMcpClient", () => {
  let client: StdioMcpClient;
  afterEach(() => client?.close());

  it("talks MCP over stdio and skips non-JSON lines", async () => {
    client = new StdioMcpClient("fake");
    await client.start(process.execPath, [FAKE_DRIVER], {});
    expect((await client.listTools()).map((t) => t.name)).toEqual(["get_desktop_state", "click", "type_text", "echo_env"]);
    const r = await client.callTool("click", { x: 1, y: 2 });
    expect(r.content?.[0]).toEqual({ type: "text", text: "clicked 1,2" });
    await expect(client.request("nope", {})).rejects.toThrow(/unknown method/);
  });

  it("starts the driver without the engine's secrets but with what it was given", async () => {
    process.env["TEAMBOT_TEST_SECRET"] = "s3cret";
    process.env["SOME_API_KEY"] = "k3y";
    try {
      client = new StdioMcpClient("fake");
      await client.start(process.execPath, [FAKE_DRIVER], { CUA_TEST_FLAG: "on" });
      const env = async (name: string) => ((await client.callTool("echo_env", { name })).content?.[0] as { text: string }).text;
      expect(await env("TEAMBOT_TEST_SECRET")).toBe("(unset)");
      expect(await env("SOME_API_KEY")).toBe("(unset)");
      expect(await env("CUA_TEST_FLAG")).toBe("on");
      expect(await env("PATH")).not.toBe("(unset)");
    } finally {
      delete process.env["TEAMBOT_TEST_SECRET"];
      delete process.env["SOME_API_KEY"];
    }
  });

  it("fails pending calls when the driver exits", async () => {
    client = new StdioMcpClient("fake");
    await client.start(process.execPath, [FAKE_DRIVER], { FAKE_CUA_EXIT_ON: "click" });
    await expect(client.callTool("click", {})).rejects.toThrow(/exited/);
    expect(client.alive).toBe(false);
  });
});

describe("HostController", () => {
  let idle: number | undefined;
  let blocked: string | undefined;
  let t: number;
  let changes: HostControl[];
  const make = (over: Partial<HostControllerOptions> = {}) =>
    new HostController({
      userIdleMs: async () => idle,
      inputBlocked: () => blocked,
      requiredIdleMs: 60_000,
      pollMs: 5,
      holdMs: 1000,
      maxWaitMs: 10_000,
      now: () => t,
      onChange: (s) => changes.push(s),
      ...over,
    });

  beforeEach(() => {
    idle = 120_000;
    blocked = undefined;
    t = 1_000_000;
    changes = [];
  });

  it("lets one agent at a time hold the PC; the rest wait in line, and every change is published once", async () => {
    const h = make();
    await h.acquire("agt_a", { input: true });
    expect(h.state()).toMatchObject({ agentId: "agt_a", state: "in-use" });
    let bGot = false;
    const b = h.acquire("agt_b", { input: true }).then(() => { bGot = true; });
    await wait(20);
    expect(bGot).toBe(false);
    expect(h.state().queue).toEqual(["agt_b"]);
    h.release("agt_a");
    await b;
    expect(h.state().agentId).toBe("agt_b");
    expect(changes.map((c) => [c.agentId, c.state, c.queue])).toEqual([
      ["agt_a", "in-use", []],
      ["agt_a", "in-use", ["agt_b"]],
      ["agt_b", "in-use", []],
    ]);
  });

  it("reads the screen without waiting for the user, but waits to take mouse and keyboard", async () => {
    idle = 1000;
    const h = make();
    await h.acquire("agt_a", { input: false });
    let took = false;
    const p = h.acquire("agt_a", { input: true }).then(() => { took = true; });
    await wait(30);
    expect(took).toBe(false);
    expect(h.state().state).toBe("waiting-for-idle");
    idle = 90_000;
    await p;
    expect(h.state().state).toBe("in-use");
    expect(changes.map((c) => c.state)).toEqual(["in-use", "waiting-for-idle", "in-use"]);
  });

  it("does not mistake the agent's own input for the user, but notices the user coming back", async () => {
    const h = make();
    await h.acquire("agt_a", { input: true });
    t += 100;
    h.done("agt_a", true);
    t += 200;
    idle = 200;
    await h.acquire("agt_a", { input: true });
    t += 5000;
    idle = 1000;
    let took = false;
    const p = h.acquire("agt_a", { input: true }).then(() => { took = true; });
    await wait(30);
    expect(took).toBe(false);
    h.allowNow();
    await p;
    expect(took).toBe(true);
  });

  it("treats an unknown idle time as 'the user is here' and gives up after maxWaitMs", async () => {
    idle = undefined;
    const h = make({ maxWaitMs: 0 });
    await expect(h.acquire("agt_a", { input: true })).rejects.toThrow(/stayed active/);
    expect(h.state().state).toBe("free");
  });

  it("refuses input when it is blocked, before taking the PC or queueing, and stops waiting when it becomes blocked", async () => {
    blocked = "no presence";
    const h = make();
    await expect(h.acquire("agt_a", { input: true })).rejects.toThrow(/no presence/);
    expect(changes).toEqual([]);
    await h.acquire("agt_a", { input: false });
    blocked = undefined;
    idle = 0;
    const p = h.acquire("agt_a", { input: true });
    await wait(20);
    blocked = "the PC is locked";
    await expect(p).rejects.toThrow(/locked/);
    expect(h.state().state).toBe("free");
  });

  it("emergency stop aborts waiting agents, blocks new host work and says when the block lapses", async () => {
    vi.useFakeTimers();
    try {
      idle = 0;
      const h = make({ stopMs: 5000 });
      const waiting = h.acquire("agt_a", { input: true });
      const rejected = expect(waiting).rejects.toThrow(/stopped/);
      await vi.advanceTimersByTimeAsync(10);
      const stopped = h.stop();
      await rejected;
      expect(stopped.stoppedUntil).toBeDefined();
      await expect(h.acquire("agt_b", { input: false })).rejects.toThrow(/stopped/);
      t += 6000;
      await vi.advanceTimersByTimeAsync(6000);
      expect(changes[changes.length - 1]).toEqual({ state: "free", queue: [] });
      await h.acquire("agt_b", { input: false });
      h.stop();
      expect(h.allowNow().stoppedUntil).toBeUndefined();
      await h.acquire("agt_b", { input: false });
      h.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the hold while another action of the same agent is still running", async () => {
    vi.useFakeTimers();
    try {
      const h = make();
      await h.acquire("agt_a", { input: false });
      await h.acquire("agt_a", { input: false });
      h.done("agt_a", false);
      await vi.advanceTimersByTimeAsync(1500);
      expect(h.state().agentId).toBe("agt_a");
      h.done("agt_a", false);
      await vi.advanceTimersByTimeAsync(1500);
      expect(h.state().state).toBe("free");
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the hold lapse when the agent stops using the PC", async () => {
    vi.useFakeTimers();
    try {
      const h = make();
      await h.acquire("agt_a", { input: false });
      h.done("agt_a", false);
      await vi.advanceTimersByTimeAsync(1500);
      expect(h.state().state).toBe("free");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("presence", () => {
  it("needs a report from the last 90 s, counts idle time on from it, and refuses a locked PC", () => {
    let t = 0;
    const p = new PresenceTracker({ now: () => t });
    expect(p.blockedReason()).toMatch(/desktop app/);
    expect(p.idleMs()).toBeUndefined();
    p.report({ idleSeconds: 30, locked: false });
    expect(p.blockedReason()).toBeUndefined();
    t += 20_000;
    expect(p.idleMs()).toBe(50_000);
    t += 71_000;
    expect(p.fresh()).toBe(false);
    expect(p.blockedReason()).toMatch(/90 seconds/);
    p.report({ idleSeconds: 900, locked: true });
    expect(p.blockedReason()).toMatch(/locked/);
  });
});

describe("idle probe", () => {
  const probes: { close(): void }[] = [];
  afterEach(() => {
    for (const p of probes.splice(0)) p.close();
    delete process.env["FAKE_IDLE_MS"];
    delete process.env["FAKE_IDLE_SILENT"];
    delete process.env["FAKE_IDLE_NO_READY"];
  });

  it("starts the helper once and asks it again and again", async () => {
    const p = lineProbe(process.execPath, [FAKE_PROBE]);
    probes.push(p);
    expect(await p.idleMs()).toBe(1);
    expect(await p.idleMs()).toBe(2);
    expect(await Promise.all([p.idleMs(), p.idleMs()])).toEqual([3, 4]);
  });

  it("starts over when the helper does not answer", async () => {
    process.env["FAKE_IDLE_SILENT"] = "1";
    const p = lineProbe(process.execPath, [FAKE_PROBE], { queryTimeoutMs: 100 });
    probes.push(p);
    expect(await p.idleMs()).toBeUndefined();
    delete process.env["FAKE_IDLE_SILENT"];
    process.env["FAKE_IDLE_MS"] = "4321";
    expect(await p.idleMs()).toBe(4321);
  });

  it("gives up for a while after repeated failed starts", async () => {
    process.env["FAKE_IDLE_NO_READY"] = "1";
    let t = 0;
    const p = lineProbe(process.execPath, [FAKE_PROBE], { maxFailures: 2, retryAfterMs: 60_000, now: () => t });
    probes.push(p);
    expect(await p.idleMs()).toBeUndefined();
    expect(await p.idleMs()).toBeUndefined();
    delete process.env["FAKE_IDLE_NO_READY"];
    expect(await p.idleMs()).toBeUndefined();
    t += 61_000;
    expect(await p.idleMs()).toBe(1);
  });

  it.skipIf(process.platform !== "win32")("measures real idle time on Windows with one compiled helper", async () => {
    const p = windowsIdleProbe();
    probes.push(p);
    const first = await p.idleMs();
    expect(Number.isFinite(first)).toBe(true);
    const started = Date.now();
    const second = await p.idleMs();
    expect(Number.isFinite(second)).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
  }, 60_000);
});

describe("host tools", () => {
  let home: ReturnType<typeof tempHome>;
  let svc: ComputerServiceExt;
  let calls: { name: string; args: Record<string, unknown> }[];
  let approvals: FakeApprovals;
  let events: ReturnType<typeof eventBus>;
  let audit: { actor: string; action: string; subject?: string; data?: Record<string, unknown> }[];
  const driver = (): HostDriver => ({
    listTools: async () => [],
    callTool: async (name, args) => {
      calls.push({ name, args });
      if (name === "get_desktop_state") return { content: [{ type: "image", data: Buffer.from("png").toString("base64"), mimeType: "image/png" }] };
      if (name === "type_text" && args["text"] === "fail") return { content: [{ type: "text", text: "no focused element" }], isError: true };
      return { content: [{ type: "text", text: `${name} ok` }] };
    },
    close: () => {},
  });
  const auditLog: Pick<AuditLog, "append"> = {
    append: (actorName, action, subject, data) => {
      audit.push({ actor: actorName, action, ...(subject ? { subject } : {}), ...(data ? { data } : {}) });
      return { seq: audit.length, at: "", actor: actorName, action, data: data ?? {}, prevHash: "", hash: "" };
    },
  };
  const make = (over: Partial<ComputerDeps> = {}) =>
    createComputerService({
      events: events.bus,
      vault: new FakeVault(),
      approvals,
      audit: auditLog,
      launcher: new FakeLauncher(),
      hostDriver: async () => driver(),
      idleProbe: null,
      log: () => {},
      ...over,
      config: { home: home.dir, ...over.config, host: { pollMs: 5, ...over.config?.host } },
    });
  const present = (idleSeconds = 600, locked = false) => svc.reportPresence({ idleSeconds, locked, shell: "desktop" });

  beforeEach(() => {
    home = tempHome();
    calls = [];
    audit = [];
    approvals = new FakeApprovals();
    events = eventBus();
    svc = make();
  });
  afterEach(async () => {
    await svc.close();
    home.cleanup();
  });

  const tool = (id: string, s = svc) => s.tools().find((t) => t.descriptor.id === id)!;

  it("every tool says what a call will do for its approval card", () => {
    for (const t of svc.tools()) expect(t.describeCall, t.descriptor.id).toBeTypeOf("function");
    expect(tool("file_write").describeCall?.({ path: "notes/plan.md", content: "x" }, "nl")).toBe("het bestand notes/plan.md schrijven");
    expect(tool("browser_type").describeCall?.({ ref: "e4", text: "warmtepomp", submit: true }, "en")).toBe("fill in “warmtepomp” on the open web page and submit it");
    expect(tool("shell").describeCall?.({ command: "dir" }, "nl")).toMatch(/^de opdracht “dir” uitvoeren /);
    expect(tool("computer_key").describeCall?.({ keys: ["ctrl", "shift", "esc"] }, "en")).toBe("press ctrl+shift+esc on your PC");
  });

  it("labels host tools by what they do and gives them room to wait", () => {
    expect(tool("computer_screenshot").descriptor).toMatchObject({ action: "read", capabilities: ["sensitive-data"], deferred: true });
    expect(tool("computer_click").descriptor).toMatchObject({ action: "system-change", deferred: true });
    expect(tool("computer_click").descriptor.timeoutMs).toBeGreaterThan(30 * 60_000);
    expect(tool("computer_screenshot").descriptor.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
  });

  it("refuses agents without PC access and lets 'view' only look, without needing the desktop app", async () => {
    await expect(tool("computer_screenshot").handler({}, ctxFor(agent("agt_none")))).rejects.toThrow(/no access/);
    const viewer = agent("agt_view", { pc: "view" });
    const shot = (await tool("computer_screenshot").handler({}, ctxFor(viewer))) as { images: { path: string }[] };
    expect(readFileSync(shot.images[0]!.path, "utf8")).toBe("png");
    await tool("computer_accessibility_tree").handler({}, ctxFor(viewer));
    await tool("computer_accessibility_tree").handler({ pid: 4, window_id: 7, max_depth: 3 }, ctxFor(viewer));
    await expect(tool("computer_click").handler({ x: 1, y: 2 }, ctxFor(viewer))).rejects.toThrow(/only look/);
    expect(calls).toEqual([
      { name: "get_desktop_state", args: {} },
      { name: "get_accessibility_tree", args: {} },
      { name: "get_window_state", args: { pid: 4, window_id: 7, max_depth: 3 } },
    ]);
  });

  it("passes only the driver's own arguments, so nothing like a path or command reaches it", async () => {
    const full = agent("agt_full", { pc: "full" });
    present();
    await expect(tool("computer_screenshot").handler({ path: "C:/x.png" }, ctxFor(full))).rejects.toThrow(/invalid input/);
    await expect(tool("computer_click").handler({ x: 1 }, ctxFor(full))).rejects.toThrow(/element_token, or both x and y/);
    await expect(tool("computer_click").handler({ x: 1, y: 2, command: "calc.exe" }, ctxFor(full))).rejects.toThrow(/invalid input/);
    await expect(tool("computer_key").handler({ key: "a", keys: ["ctrl", "a"] }, ctxFor(full))).rejects.toThrow(/not both/);
    await expect(tool("computer_accessibility_tree").handler({ pid: 4 }, ctxFor(full))).rejects.toThrow(/together/);
    expect(calls).toEqual([]);
  });

  it("refuses mouse and keyboard without a recent presence report from the desktop app, and on a locked PC", async () => {
    const full = agent("agt_full", { pc: "full" });
    await expect(tool("computer_click").handler({ x: 1, y: 2 }, ctxFor(full))).rejects.toThrow(/desktop app/);
    present(600, true);
    await expect(tool("computer_type").handler({ text: "hi" }, ctxFor(full))).rejects.toThrow(/locked/);
    const op = agent("agt_op", { pc: "operate-with-approval" });
    await expect(tool("computer_click").handler({ x: 1, y: 2 }, ctxFor(op))).rejects.toThrow(/locked/);
    expect(calls).toEqual([]);
    expect(approvals.requested).toEqual([]);
    expect(svc.hostState().state).toBe("free");
  });

  it("asks approval at 'operate-with-approval' and remembers an always-for-agent answer", async () => {
    present();
    const op = agent("agt_op", { pc: "operate-with-approval" });
    approvals.decision = { status: "denied", scope: "once" };
    await expect(tool("computer_click").handler({ x: 1, y: 2 }, ctxFor(op))).rejects.toThrow(/did not approve/);
    expect(calls).toEqual([]);
    approvals.decision = { status: "approved", scope: "always-for-agent" };
    await tool("computer_click").handler({ x: 1, y: 2 }, ctxFor(op));
    await tool("computer_key").handler({ keys: ["ctrl", "s"] }, ctxFor(op));
    expect(approvals.requested).toHaveLength(2);
    expect(approvals.requested.map((a) => a.title)).toEqual(["Agent agt_op wil op je pc klikken op (1, 2)", "Agent agt_op wil op je pc klikken op (1, 2)"]);
    expect(calls.map((c) => c.name)).toEqual(["click", "hotkey"]);
  });

  it("writes the host approval in the person's language (Settings.locale), not the agent's", async () => {
    await svc.close();
    svc = make({ locale: () => "en" });
    present();
    const op = agent("agt_op", { pc: "operate-with-approval" });
    approvals.decision = { status: "approved", scope: "once" };
    await tool("computer_click").handler({ x: 1, y: 2 }, ctxFor(op));
    expect(op.language).toBe("nl");
    expect(approvals.requested[0]!.title).toBe("Agent agt_op wants to click on your PC at (1, 2)");
    expect(approvals.requested[0]!.explanation).toContain("operate with approval");
  });

  it("does not ask a second time when the gate already got the person's approval", async () => {
    present();
    const op = agent("agt_op", { pc: "operate-with-approval" });
    await tool("computer_click").handler({ element_token: "tok_1" }, ctxFor(op, { approvalId: "apr_gate" }));
    expect(approvals.requested).toEqual([]);
    expect(calls).toEqual([{ name: "click", args: { element_token: "tok_1" } }]);
    expect(audit[0]).toMatchObject({ actor: "agent:agt_op", action: "host.click", data: { approvalId: "apr_gate" } });
  });

  it("keeps one open approval for a repeated identical call instead of asking again", async () => {
    await svc.close();
    svc = make({ config: { host: { approvalWaitMs: 50 } } });
    present();
    const op = agent("agt_op", { pc: "operate-with-approval" });
    approvals.decision = "hold";
    await expect(tool("computer_type").handler({ text: "hello" }, ctxFor(op))).rejects.toThrow(/not answered/);
    expect(approvals.requested).toHaveLength(1);
    present();
    const second = tool("computer_type").handler({ text: "hello" }, ctxFor(op));
    await wait(10);
    approvals.decide("apr_1", true, "once");
    await second;
    expect(approvals.requested).toHaveLength(1);
    expect(calls).toEqual([{ name: "type_text", args: { text: "hello" } }]);
  });

  it("runs actions for 'full' without asking, keeps typed text out of the audit log and reports driver errors", async () => {
    present();
    const full = agent("agt_full", { pc: "full" });
    expect(await tool("computer_type").handler({ text: "my secret note" }, ctxFor(full))).toMatchObject({ text: "type_text ok" });
    expect(await tool("computer_key").handler({ key: "enter" }, ctxFor(full))).toMatchObject({ text: "press_key ok" });
    await expect(tool("computer_type").handler({ text: "fail" }, ctxFor(full))).rejects.toThrow(/no focused element/);
    expect(approvals.requested).toHaveLength(0);
    expect(audit[0]).toMatchObject({ actor: "agent:agt_full", action: "host.type_text", subject: "computer_type", data: { args: { textLength: 14 } } });
    expect(JSON.stringify(audit)).not.toContain("secret");
    expect(svc.hostState().agentId).toBe("agt_full");
    await svc.release("agt_full");
    expect(svc.hostState().state).toBe("free");
  });

  it("waits while the user is busy at the PC and goes ahead when the user allows it", async () => {
    present(0);
    const full = agent("agt_full", { pc: "full" });
    const click = tool("computer_click").handler({ x: 5, y: 5 }, ctxFor(full));
    await wait(30);
    expect(calls).toEqual([]);
    expect(svc.hostState()).toMatchObject({ agentId: "agt_full", state: "waiting-for-idle" });
    expect(svc.sessions()).toEqual([expect.objectContaining({ agentId: "agt_full", kind: "host", state: "starting" })]);
    expect(svc.allowHost(60_000).agentId).toBe("agt_full");
    await click;
    expect(calls.map((c) => c.name)).toEqual(["click"]);
  });

  it("publishes host.control and a host computer.session on every change", async () => {
    present();
    const full = agent("agt_full", { pc: "full" });
    await tool("computer_click").handler({ x: 1, y: 2 }, ctxFor(full));
    await svc.release("agt_full");
    const host = events.seen.filter((e) => e.type === "host.control").map((e) => e.data as HostControl);
    expect(host.map((h) => [h.agentId, h.state])).toEqual([["agt_full", "in-use"], [undefined, "free"]]);
    const sessions = events.seen.filter((e) => e.type === "computer.session").map((e) => e.data as { kind: string; state: string });
    expect(sessions).toEqual([
      expect.objectContaining({ kind: "host", agentId: "agt_full", state: "busy" }),
      expect.objectContaining({ kind: "host", agentId: "agt_full", state: "stopped" }),
    ]);
    const stopped = svc.stopHost();
    expect(stopped.stoppedUntil).toBeDefined();
    expect(events.seen.filter((e) => e.type === "host.control").at(-1)!.data).toMatchObject({ state: "free", stoppedUntil: stopped.stoppedUntil });
  });

  it("keeps only the newest screenshots in the workspace", async () => {
    await svc.close();
    svc = make({ config: { files: { keepScreenshots: 2 } } });
    const viewer = agent("agt_view", { pc: "view" });
    const paths: string[] = [];
    for (let i = 0; i < 4; i++) {
      const r = (await tool("computer_screenshot").handler({}, ctxFor(viewer))) as { images: { path: string }[] };
      paths.push(r.images[0]!.path);
      await wait(5);
    }
    const left = readdirSync(join(svc.workspace("agt_view"), "screenshots")).sort();
    expect(left).toHaveLength(2);
    expect(left).toEqual(paths.slice(2).map((p) => p.split(/[\\/]/).pop()).sort());
  });

  it("starts a new driver when the old one died instead of failing from then on", async () => {
    let made = 0;
    let alive = true;
    const s2 = make({
      hostDriver: async () => {
        made++;
        alive = true;
        return { ...driver(), alive: () => alive };
      },
    });
    const shot = tool("computer_screenshot", s2);
    const viewer = agent("agt_v", { pc: "view" });
    await shot.handler({}, ctxFor(viewer));
    await shot.handler({}, ctxFor(viewer));
    expect(made).toBe(1);
    alive = false;
    await shot.handler({}, ctxFor(viewer));
    expect(made).toBe(2);
    await s2.close();
  });

  it("says plainly when cua-driver is not installed", async () => {
    const s2 = make({ hostDriver: null });
    await expect(tool("computer_screenshot", s2).handler({}, ctxFor(agent("agt_f", { pc: "full" })))).rejects.toThrow(/cua-driver is not installed/);
    await s2.close();
  });
});
