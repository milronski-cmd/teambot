import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HostControl, type HostControlOptions } from "../src/host/control.ts";
import { CUA_ENV, cuaMcpCommand, cuaServeCommand, cuaSocketPath, findCuaDriver } from "../src/host/cua.ts";
import type { HostDriver } from "../src/host/driver.ts";
import { StdioMcpClient } from "../src/host/mcp-client.ts";
import { createComputerService } from "../src/service.ts";
import type { ComputerServiceExt } from "../src/types.ts";
import { agent, ctxFor, eventBus, FakeApprovals, FakeLauncher, FakeVault, tempHome } from "./fakes.ts";

const FAKE_DRIVER = fileURLToPath(new URL("./fixtures/fake-cua-driver.mjs", import.meta.url));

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
    expect((await client.listTools()).map((t) => t.name)).toEqual(["screenshot", "click", "type_text"]);
    const r = await client.callTool("click", { x: 1, y: 2 });
    expect(r.content?.[0]).toEqual({ type: "text", text: "clicked 1,2" });
    await expect(client.request("nope", {})).rejects.toThrow(/unknown method/);
  });

  it("fails pending calls when the driver exits", async () => {
    client = new StdioMcpClient("fake");
    await client.start(process.execPath, [FAKE_DRIVER], { FAKE_CUA_EXIT_ON: "click" });
    await expect(client.callTool("click", {})).rejects.toThrow(/exited/);
    expect(client.alive).toBe(false);
  });
});

describe("HostControl", () => {
  let idle: number | undefined;
  let t: number;
  const make = (over: Partial<HostControlOptions> = {}) =>
    new HostControl({ userIdleMs: async () => idle, requiredIdleMs: 60_000, pollMs: 5, holdMs: 1000, maxWaitMs: 10_000, now: () => t, ...over });

  beforeEach(() => {
    idle = 120_000;
    t = 1_000_000;
  });

  it("lets one agent at a time hold the PC; the rest wait in line", async () => {
    const h = make();
    await h.acquire("agt_a", { input: true });
    expect(h.state()).toMatchObject({ agentId: "agt_a", state: "in-use" });
    let bGot = false;
    const b = h.acquire("agt_b", { input: true }).then(() => { bGot = true; });
    await new Promise((r) => setTimeout(r, 20));
    expect(bGot).toBe(false);
    expect(h.state().queue).toEqual(["agt_b"]);
    h.release("agt_a");
    await b;
    expect(h.state().agentId).toBe("agt_b");
  });

  it("reads the screen without waiting for the user, but waits to take mouse and keyboard", async () => {
    idle = 1000;
    const h = make();
    await h.acquire("agt_a", { input: false });
    let took = false;
    const p = h.acquire("agt_a", { input: true }).then(() => { took = true; });
    await new Promise((r) => setTimeout(r, 30));
    expect(took).toBe(false);
    expect(h.state().state).toBe("waiting-for-idle");
    idle = 90_000;
    await p;
    expect(h.state().state).toBe("in-use");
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
    await new Promise((r) => setTimeout(r, 30));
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

  it("emergency stop aborts waiting agents and blocks new host work", async () => {
    idle = 0;
    const h = make();
    const waiting = h.acquire("agt_a", { input: true });
    await new Promise((r) => setTimeout(r, 10));
    h.stop();
    await expect(waiting).rejects.toThrow(/stopped/);
    await expect(h.acquire("agt_b", { input: false })).rejects.toThrow(/stopped/);
    expect(h.state().stoppedUntil).toBeDefined();
    h.allowNow();
    await h.acquire("agt_b", { input: false });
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

describe("host tools", () => {
  let home: ReturnType<typeof tempHome>;
  let svc: ComputerServiceExt;
  let calls: { name: string; args: Record<string, unknown> }[];
  let approvals: FakeApprovals;
  const driver = (): HostDriver => ({
    listTools: async () => [],
    callTool: async (name, args) => {
      calls.push({ name, args });
      if (name === "screenshot") return { content: [{ type: "image", data: Buffer.from("png").toString("base64"), mimeType: "image/png" }] };
      if (name === "type_text" && args["text"] === "fail") return { content: [{ type: "text", text: "no focused element" }], isError: true };
      return { content: [{ type: "text", text: `${name} ok` }] };
    },
    close: () => {},
  });

  beforeEach(() => {
    home = tempHome();
    calls = [];
    approvals = new FakeApprovals();
    svc = createComputerService({
      events: eventBus().bus,
      vault: new FakeVault(),
      approvals,
      launcher: new FakeLauncher(),
      hostDriver: async () => driver(),
      userIdleMs: async () => 10 * 60_000,
      log: () => {},
      config: { home: home.dir, host: { pollMs: 5 } },
    });
  });
  afterEach(async () => {
    await svc.close();
    home.cleanup();
  });

  const tool = (id: string) => svc.tools().find((t) => t.descriptor.id === id)!;

  it("labels host tools by what they do", () => {
    expect(tool("computer_screenshot").descriptor).toMatchObject({ action: "read", capabilities: ["sensitive-data"], deferred: true });
    expect(tool("computer_click").descriptor).toMatchObject({ action: "system-change" });
  });

  it("refuses agents without PC access and lets 'view' only look", async () => {
    await expect(tool("computer_screenshot").handler({}, ctxFor(agent("agt_none")))).rejects.toThrow(/no access/);
    const viewer = agent("agt_view", { pc: "view" });
    const shot = (await tool("computer_screenshot").handler({}, ctxFor(viewer))) as { images: { path: string }[] };
    expect(readFileSync(shot.images[0]!.path, "utf8")).toBe("png");
    await tool("computer_accessibility_tree").handler({}, ctxFor(viewer));
    await tool("computer_accessibility_tree").handler({ pid: 4, window_id: 7 }, ctxFor(viewer));
    await expect(tool("computer_click").handler({ x: 1, y: 2 }, ctxFor(viewer))).rejects.toThrow(/only look/);
    expect(calls.map((c) => c.name)).toEqual(["screenshot", "get_accessibility_tree", "get_window_state"]);
  });

  it("asks approval at 'operate-with-approval' and remembers an always-for-agent answer", async () => {
    const op = agent("agt_op", { pc: "operate-with-approval" });
    approvals.decision = { status: "denied", scope: "once" };
    await expect(tool("computer_click").handler({ x: 1, y: 2 }, ctxFor(op))).rejects.toThrow(/did not approve/);
    expect(calls).toEqual([]);
    approvals.decision = { status: "approved", scope: "always-for-agent" };
    await tool("computer_click").handler({ x: 1, y: 2 }, ctxFor(op));
    await tool("computer_key").handler({ keys: ["ctrl", "s"] }, ctxFor(op));
    expect(approvals.requested).toHaveLength(2);
    expect(approvals.requested[0]!.title).toContain("Agent agt_op");
    expect(calls.map((c) => c.name)).toEqual(["click", "hotkey"]);
  });

  it("runs actions for 'full' without asking and reports driver errors", async () => {
    const full = agent("agt_full", { pc: "full" });
    expect(await tool("computer_type").handler({ text: "hi" }, ctxFor(full))).toMatchObject({ text: "type_text ok" });
    expect(await tool("computer_key").handler({ key: "enter" }, ctxFor(full))).toMatchObject({ text: "press_key ok" });
    await expect(tool("computer_type").handler({ text: "fail" }, ctxFor(full))).rejects.toThrow(/no focused element/);
    expect(approvals.requested).toHaveLength(0);
    expect(svc.hostState().agentId).toBe("agt_full");
    await svc.release("agt_full");
    expect(svc.hostState().state).toBe("free");
  });

  it("starts a new driver when the old one died instead of failing from then on", async () => {
    let made = 0;
    let alive = true;
    const s2 = createComputerService({
      events: eventBus().bus, vault: new FakeVault(), launcher: new FakeLauncher(), log: () => {}, userIdleMs: async () => 10 * 60_000, config: { home: home.dir },
      hostDriver: async () => {
        made++;
        alive = true;
        return { ...driver(), alive: () => alive };
      },
    });
    const shot = s2.tools().find((t) => t.descriptor.id === "computer_screenshot")!;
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
    const s2 = createComputerService({ events: eventBus().bus, vault: new FakeVault(), launcher: new FakeLauncher(), hostDriver: null, log: () => {}, config: { home: home.dir } });
    const shot = s2.tools().find((t) => t.descriptor.id === "computer_screenshot")!;
    await expect(shot.handler({}, ctxFor(agent("agt_f", { pc: "full" })))).rejects.toThrow(/cua-driver is not installed/);
    await s2.close();
  });
});
