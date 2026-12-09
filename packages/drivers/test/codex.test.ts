import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { Db, EventLog } from "@teambot/store";
import { codexMcpConfig, codexWindows, createCodexDriver, supportsMcpStartup } from "../src/codex.ts";
import { teamBotMount } from "../src/shared.ts";
import type { ExternalAgentDriver } from "../src/types.ts";
import { alive, nodeLaunch, readLog, request, teambotHttp, teambotMcp, tempDir, waitUntil } from "./helpers.ts";

const drivers: ExternalAgentDriver[] = [];
afterEach(async () => {
  await Promise.all(drivers.splice(0).map((d) => d.close()));
});

function make(env: Record<string, string> = {}, over: Parameters<typeof createCodexDriver>[0] = {}) {
  const log = join(tempDir(), "log.jsonl");
  const driver = createCodexDriver({
    env: { ...process.env, FAKE_LOG: log, ...env },
    ...over,
    codex: { launch: nodeLaunch("fake-codex.mjs"), ...(over.codex ?? {}) },
  });
  drivers.push(driver);
  return { driver, log };
}

const inbound = (log: string, method: string) => readLog(log).filter((e) => e.kind === "in" && e.msg.method === method).map((e) => e.msg.params);

describe("codex driver", () => {
  it("runs a turn: system as developer instructions, MCP in the thread config, text once, usage from this turn only", async () => {
    const { driver, log } = make();
    const r = request();
    const res = await driver.run(r.req);
    expect(res.finish).toBe("stop");
    expect(res.sessionId).toMatch(/^thread-/);
    expect(r.text()).toBe("Hello from Codexunstreamed tail");
    expect(r.text()).not.toContain("NOISE");
    expect(res.usage).toEqual({ inputTokens: 120, outputTokens: 30, cachedInputTokens: 100, costUsd: 0 });
    expect(r.usageSum()).toEqual(res.usage);
    const start = inbound(log, "thread/start")[0];
    expect(start).toMatchObject({
      developerInstructions: "You are a careful tester.",
      approvalPolicy: "untrusted",
      sandbox: "workspace-write",
      config: {
        "mcp_servers.teambot.command": "node",
        "mcp_servers.teambot.args": ["teambot-mcp.js"],
        "mcp_servers.teambot.env": { TEAMBOT_MCP_TOKEN: "tok-123" },
        "mcp_servers.teambot.default_tools_approval_mode": "approve",
      },
    });
    expect(inbound(log, "turn/start")[0].input).toEqual([{ type: "text", text: "hello" }]);
    expect(readLog(log).find((e) => e.kind === "spawn")!.argv).toEqual(["app-server"]);
  });

  it("routes command and file approvals to onPermission", async () => {
    const { driver, log } = make();
    const r = request({ input: "[tool][edit]" });
    await driver.run(r.req);
    expect(r.permissions.map((p) => p.toolId)).toEqual(["shell", "edit"]);
    expect(r.permissions[0]).toMatchObject({ input: { command: "npm test", cwd: "/w", reason: "run tests" }, description: "npm test\nrun tests" });
    expect(readLog(log).filter((e) => e.kind === "approval").map((e) => e.answer.decision)).toEqual(["accept", "accept"]);
    expect(r.events).toContainEqual({ type: "tool-call", callId: "cmd1", toolId: "shell", input: { command: "npm test", cwd: "/w" } });
    expect(r.events).toContainEqual({ type: "tool-result", callId: "cmd1", output: { output: "pass", exitCode: 0 } });
  });

  it("declines when onPermission says no", async () => {
    const { driver, log } = make();
    const r = request({ input: "[tool]", onPermission: async () => false });
    await driver.run(r.req);
    expect(readLog(log).find((e) => e.kind === "approval")!.answer).toEqual({ decision: "decline" });
    expect(r.events.find((e) => e.type === "tool-result")).toMatchObject({ isError: true });
  });

  it("routes a request for extra sandbox permissions to onPermission", async () => {
    const { driver, log } = make();
    const ok = request({ input: "[perms]" });
    await driver.run(ok.req);
    expect(ok.permissions).toEqual([{
      toolId: "codex:permissions",
      input: { permissions: { network: { enabled: true } }, reason: "needs network" },
      description: 'Requested permissions: {"network":{"enabled":true}}\nneeds network',
    }]);
    await driver.run(request({ input: "[perms]", onPermission: async () => false }).req);
    expect(readLog(log).filter((e) => e.kind === "approval").map((e) => e.answer)).toEqual([
      { permissions: { network: { enabled: true } }, scope: "turn" },
      { permissions: {}, scope: "turn" },
    ]);
  });

  it("pre-approves TeamBot's MCP tools without asking", async () => {
    const { driver, log } = make();
    const r = request({ input: "[mcpask]" });
    await driver.run(r.req);
    expect(r.permissions).toHaveLength(0);
    expect(readLog(log).find((e) => e.kind === "approval")!.answer).toEqual({ action: "accept", content: {} });
  });

  it("waits for TeamBot's MCP server to start before sending the turn", async () => {
    const { driver, log } = make({ FAKE_MCP_SLOW: "300" });
    expect((await driver.run(request().req)).finish).toBe("stop");
    const entries = readLog(log);
    const ready = entries.findIndex((e) => e.kind === "mcp-startup" && e.name === "teambot" && e.status === "ready");
    const turn = entries.findIndex((e) => e.kind === "in" && e.msg.method === "turn/start");
    expect(ready).toBeGreaterThanOrEqual(0);
    expect(ready).toBeLessThan(turn);
  });

  it("warns and still runs when TeamBot's MCP server fails to start", async () => {
    const bus = new EventLog(Db.memory());
    const { driver } = make({ FAKE_MCP_FAIL: "teambot" }, { bus });
    expect((await driver.run(request().req)).finish).toBe("stop");
    expect(bus.since(0).some((e) => e.type === "system" && e.data.message.includes("spawn ENOENT"))).toBe(true);
  });

  it("does not wait longer than mcpStartupTimeoutMs for an MCP server that never reports", async () => {
    const { driver } = make({ FAKE_MCP_SLOW: "25000" }, { codex: { mcpStartupTimeoutMs: 200 } });
    const started = Date.now();
    expect((await driver.run(request().req)).finish).toBe("stop");
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it("counts usage reported before the turn/start response", async () => {
    const { driver } = make({ FAKE_USAGE_EARLY: "1" });
    const r = request();
    const res = await driver.run(r.req);
    expect(res.usage).toEqual({ inputTokens: 160, outputTokens: 30, cachedInputTokens: 100, costUsd: 0 });
    expect(r.usageSum()).toEqual(res.usage);
  });

  it("delivers changed instructions again when turn/start was refused", async () => {
    const { driver, log } = make();
    const first = await driver.run(request().req);
    const changed = { resumeSessionId: first.sessionId!, system: "Changed instructions" };
    expect((await driver.run(request({ ...changed, input: "[reject]" }).req)).finish).toBe("error");
    await driver.run(request(changed).req);
    const texts = inbound(log, "turn/start").map((p) => p.input[0].text as string);
    expect(texts[1]).toContain("<updated-instructions>");
    expect(texts[2]).toContain("<updated-instructions>");
    await driver.run(request(changed).req);
    expect(inbound(log, "turn/start")[3].input[0].text).toBe("hello");
  });

  it("maps MCP tool calls and plans", async () => {
    const { driver } = make();
    const r = request({ input: "[mcp][plan]" });
    await driver.run(r.req);
    expect(r.events).toContainEqual({ type: "tool-call", callId: "mcp1", toolId: "mcp:teambot:memory_search", input: { query: "x" } });
    expect(r.events).toContainEqual({ type: "plan", items: [{ title: "Inspect", done: true }, { title: "Fix", done: false }] });
  });

  it("reports a usage limit as finish=limit", async () => {
    const { driver } = make();
    const res = await driver.run(request({ input: "[limit]" }).req);
    expect(res.finish).toBe("limit");
    expect(res.error).toMatch(/usage limit/);
  });

  it("interrupts on stop", async () => {
    const { driver, log } = make();
    const ac = new AbortController();
    const r = request({ input: "[slow]", signal: ac.signal, onEvent: (e) => { if (e.type === "text") ac.abort(); } });
    const res = await driver.run(r.req);
    expect(res.finish).toBe("stopped");
    expect(inbound(log, "turn/interrupt")).toHaveLength(1);
  });

  it("does not start the turn when stopped while the thread is being opened", async () => {
    const { driver, log } = make({ FAKE_SLOW_SESSION: "400" });
    const ac = new AbortController();
    const run = driver.run(request({ signal: ac.signal }).req);
    expect(await waitUntil(() => inbound(log, "thread/start").length > 0)).toBe(true);
    ac.abort();
    const res = await run;
    expect(res.finish).toBe("stopped");
    expect(res.usage).toMatchObject({ inputTokens: 0, outputTokens: 0 });
    expect(inbound(log, "turn/start")).toEqual([]);
  });

  it("stops the app-server when the initialize handshake fails", async () => {
    const { driver, log } = make({ FAKE_INIT_ERROR: "1" });
    const res = await driver.run(request().req);
    expect(res.finish).toBe("error");
    const pid = readLog(log).find((e) => e.kind === "spawn")!.pid as number;
    expect(await waitUntil(() => !alive(pid))).toBe(true);
  });

  it("steers with turn/steer once the session is known", async () => {
    const { driver, log } = make();
    let thread = "";
    const r = request({
      input: "[steer]",
      onSession: (id) => { thread = id; },
      onEvent: (e) => {
        if (e.type === "text" && e.delta === "first ") void driver.steer!(thread, "use vitest");
      },
    });
    const res = await driver.run(r.req);
    expect(res.finish).toBe("stop");
    expect(r.text()).toContain("steered: use vitest");
    expect(inbound(log, "turn/steer")[0]).toMatchObject({ threadId: res.sessionId, expectedTurnId: "turn-1" });
    await expect(driver.steer!("nope", "x")).rejects.toThrow();
  });

  it("returns an error with stderr when the app-server dies", async () => {
    const { driver } = make();
    const res = await driver.run(request({ input: "[crash]" }).req);
    expect(res.finish).toBe("error");
    expect(res.error).toMatch(/codex panicked/);
  });

  it("resumes a known thread with the original instructions and a one-time update note", async () => {
    const db = Db.memory();
    const { driver, log } = make({}, { db });
    db.run("INSERT INTO drivers_sessions (driver, session_id, prefix, current_hash, updated_at) VALUES ('cli:codex', 'known-thread', 'Original', ?, ?)", [
      (await import("../src/state.ts")).sha256("Original"), new Date().toISOString(),
    ]);
    const res = await driver.run(request({ resumeSessionId: "known-thread", system: "Newer" }).req);
    expect(res.sessionId).toBe("known-thread");
    expect(inbound(log, "thread/resume")[0]).toMatchObject({ threadId: "known-thread", developerInstructions: "Original" });
    const text = inbound(log, "turn/start")[0].input[0].text as string;
    expect(text).toContain("<updated-instructions>\nNewer\n</updated-instructions>");
    await driver.run(request({ resumeSessionId: "known-thread", system: "Newer" }).req);
    expect(inbound(log, "turn/start")[1].input[0].text).toBe("hello");
  });

  it("starts a new thread with a warning when resume fails", async () => {
    const db = Db.memory();
    const bus = new EventLog(db);
    const { driver } = make({}, { db, bus });
    const res = await driver.run(request({ resumeSessionId: "gone-thread" }).req);
    expect(res.finish).toBe("stop");
    expect(res.sessionId).not.toBe("gone-thread");
    expect(bus.since(0).some((e) => e.type === "system" && e.data.message.includes("gone-thread"))).toBe(true);
  });

  it("reads usage windows from the CLI's rate limits", async () => {
    const { driver } = make();
    expect(await driver.usageWindows!()).toEqual([{ name: "five_hour", usedFraction: 0.1, resetsAt: new Date(2_000_000_000_000).toISOString() }]);
    await driver.run(request().req);
    expect(await driver.usageWindows!()).toEqual([
      { name: "five_hour", usedFraction: 0.25, resetsAt: new Date(2_000_000_000_000).toISOString() },
      { name: "seven_day", usedFraction: 0.6, resetsAt: new Date(2_000_500_000_000).toISOString() },
    ]);
  });

  it("strips OpenAI keys and reports login", async () => {
    const { driver, log } = make({ OPENAI_API_KEY: "sk-secret" });
    await driver.run(request().req);
    expect(readLog(log).find((e) => e.kind === "spawn")!.env.OPENAI_API_KEY).toBeNull();
    expect(await driver.available()).toMatchObject({ ok: true, loggedIn: true });
    expect(await make({ FAKE_LOGGED_IN: "0" }).driver.available()).toMatchObject({ ok: true, loggedIn: false });
  });

  it("builds config for TeamBot's server alone and parses windows", () => {
    expect(codexMcpConfig(teamBotMount([teambotHttp, teambotMcp], { http: true }))).toEqual({
      "mcp_servers.teambot.url": "http://127.0.0.1:4849/mcp",
      "mcp_servers.teambot.http_headers": { authorization: "Bearer tok-123" },
      "mcp_servers.teambot.default_tools_approval_mode": "approve",
    });
    expect(codexMcpConfig(teamBotMount([{ ...teambotMcp, id: "other" }], { http: true }))).toEqual({});
    expect(codexWindows({ primary: { usedPercent: 150, windowDurationMins: 60 } })).toEqual([{ name: "60m", usedFraction: 1 }]);
    expect(codexWindows(null)).toEqual([]);
    expect(supportsMcpStartup("codex_cli_rs/0.116.2 (Windows 11)")).toBe(false);
    expect(supportsMcpStartup("codex_cli_rs/0.117.0")).toBe(true);
    expect(supportsMcpStartup(undefined)).toBe(true);
  });
});
