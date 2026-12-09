import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { Db, EventLog } from "@teambot/store";
import { claudeToolId, claudeWindow, createClaudeCodeDriver } from "../src/claude.ts";
import type { ExternalAgentDriver } from "../src/types.ts";
import { alive, nodeLaunch, readLog, request, teambotHttp, teambotMcp, tempDir, waitUntil } from "./helpers.ts";

const drivers: ExternalAgentDriver[] = [];
afterEach(async () => {
  await Promise.all(drivers.splice(0).map((d) => d.close()));
});

function make(env: Record<string, string> = {}, over: Parameters<typeof createClaudeCodeDriver>[0] = {}) {
  const log = join(tempDir(), "log.jsonl");
  const driver = createClaudeCodeDriver({
    env: { ...process.env, FAKE_LOG: log, ...env },
    ...over,
    claude: { launch: nodeLaunch("fake-claude.mjs"), ...(over.claude ?? {}) },
  });
  drivers.push(driver);
  return { driver, log };
}

describe("claude code driver", () => {
  it("streams text once, returns the session and a usage total equal to the usage events", async () => {
    const { driver, log } = make();
    const r = request();
    const res = await driver.run(r.req);
    expect(res.finish).toBe("stop");
    expect(res.sessionId).toBeTruthy();
    expect(r.text()).toBe("Hello world");
    expect(res.usage.inputTokens).toBe(110);
    expect(res.usage.cachedInputTokens).toBe(100);
    expect(res.usage.costUsd).toBe(0);
    expect(r.usageSum()).toEqual(res.usage);
    const spawn = readLog(log).find((e) => e.kind === "spawn")!;
    expect(spawn.argv).toEqual(expect.arrayContaining(["--permission-prompt-tool", "stdio", "--strict-mcp-config", "--append-system-prompt", "You are a careful tester."]));
    expect(spawn.argv[spawn.argv.indexOf("--setting-sources") + 1]).toBe("");
    expect(spawn.argv[spawn.argv.indexOf("--allowedTools") + 1]).toBe("mcp__teambot");
    expect(spawn.mcp.teambot).toEqual({ type: "stdio", command: "node", args: ["teambot-mcp.js"], env: { TEAMBOT_MCP_TOKEN: "tok-123" } });
  });

  it("emits unstreamed text and reasoning from the full assistant message", async () => {
    const { driver } = make();
    const r = request({ input: "[thinking]" });
    await driver.run(r.req);
    expect(r.events.filter((e) => e.type === "reasoning")).toEqual([{ type: "reasoning", delta: "hmm" }]);
    expect(r.text()).toBe("unstreamed");
  });

  it("routes permission prompts to onPermission and fails closed when it throws", async () => {
    const { driver, log } = make();
    const ok = request({ input: "[tool]" });
    await driver.run(ok.req);
    expect(ok.permissions).toEqual([{ toolId: "shell", input: { command: "echo hi", description: "Print hi" }, description: "echo hi\nPrint hi" }]);
    expect(ok.events).toContainEqual({ type: "tool-call", callId: expect.any(String), toolId: "shell", input: { command: "echo hi", description: "Print hi" } });
    expect(ok.events).toContainEqual({ type: "tool-result", callId: expect.any(String), output: "hi" });

    const denied = request({ input: "[tool]", onPermission: async () => { throw new Error("gate down"); } });
    await driver.run(denied.req);
    const answers = readLog(log).filter((e) => e.kind === "permission").map((e) => e.answer.behavior);
    expect(answers).toEqual(["allow", "deny"]);
    expect(denied.events.find((e) => e.type === "tool-result")).toMatchObject({ isError: true });
  });

  it("answers the CLI's own question tool without asking the gate", async () => {
    const { driver, log } = make();
    const r = request({ input: "[ask]" });
    await driver.run(r.req);
    expect(r.permissions).toHaveLength(0);
    expect(readLog(log).find((e) => e.kind === "permission")!.answer.behavior).toBe("deny");
  });

  it("pre-approves TeamBot's own tools when the CLI asks about them anyway", async () => {
    const { driver, log } = make({ FAKE_ASK_MCP: "1" });
    const r = request({ input: "[mcp]" });
    await driver.run(r.req);
    expect(r.permissions).toHaveLength(0);
    expect(readLog(log).find((e) => e.kind === "permission")!.answer.behavior).toBe("allow");
  });

  it("mounts the HTTP entry of TeamBot's server, or the stdio one with mcpHttp false", async () => {
    const http = make();
    await http.driver.run(request({ mcpServers: [teambotMcp, teambotHttp] }).req);
    expect(readLog(http.log).find((e) => e.kind === "spawn")!.mcp.teambot.type).toBe("http");
    const stdio = make({}, { claude: { mcpHttp: false } });
    await stdio.driver.run(request({ mcpServers: [teambotHttp, teambotMcp] }).req);
    expect(readLog(stdio.log).find((e) => e.kind === "spawn")!.mcp.teambot.type).toBe("stdio");
  });

  it("forwards a subagent's tool calls and usage, not its text", async () => {
    const { driver } = make();
    const r = request({ input: "[subagent]" });
    const res = await driver.run(r.req);
    expect(r.events).toContainEqual({ type: "tool-call", callId: expect.any(String), toolId: "subagent", input: { description: "look around", prompt: "list files" } });
    expect(r.events).toContainEqual({ type: "tool-call", callId: "toolu_sub1", toolId: "shell", input: { command: "ls" } });
    expect(r.events).toContainEqual({ type: "tool-result", callId: "toolu_sub1", output: "a.txt" });
    expect(r.text()).toBe("done");
    expect(res.usage.outputTokens).toBe(13);
    expect(r.usageSum()).toEqual(res.usage);
  });

  it("maps MCP tool names back to TeamBot ids and TodoWrite to a plan", async () => {
    const { driver } = make();
    const mcp = request({ input: "[mcp]" });
    await driver.run(mcp.req);
    expect(mcp.events).toContainEqual({ type: "tool-call", callId: expect.any(String), toolId: "mcp:teambot:memory_search", input: { query: "x" } });
    expect(mcp.permissions).toHaveLength(0);

    const todo = request({ input: "[todo]" });
    await driver.run(todo.req);
    expect(todo.events).toContainEqual({ type: "plan", items: [{ title: "Read", done: true }, { title: "Write", done: false }] });
    expect(todo.events.some((e) => e.type === "tool-call")).toBe(false);
  });

  it("reports a usage limit as finish=limit and records the window", async () => {
    const { driver } = make();
    const r = request({ input: "[limit]" });
    const res = await driver.run(r.req);
    expect(res.finish).toBe("limit");
    expect(res.error).toMatch(/usage limit/);
    expect(await driver.usageWindows!()).toEqual([{ name: "five_hour", usedFraction: 1, resetsAt: new Date(2_000_000_000_000).toISOString() }]);
  });

  it("keeps usage windows from rate_limit_event in the Db across driver instances", async () => {
    const db = Db.memory();
    const info = { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.97, resetsAt: 2_000_000_000 };
    const { driver } = make({ FAKE_RATE_LIMIT: JSON.stringify(info) }, { db });
    await driver.run(request().req);
    const again = createClaudeCodeDriver({ db });
    expect(await again.usageWindows!()).toEqual([{ name: "seven_day", usedFraction: 0.97, resetsAt: new Date(2_000_000_000_000).toISOString() }]);
  });

  it("stops: interrupts the turn and returns finish=stopped", async () => {
    const { driver } = make();
    const ac = new AbortController();
    const r = request({ input: "[slow]", signal: ac.signal, onEvent: (e) => { if (e.type === "text") ac.abort(); } });
    const res = await driver.run(r.req);
    expect(res.finish).toBe("stopped");
  });

  it("kills a CLI that ignores the interrupt after the grace period", async () => {
    const { driver } = make({ FAKE_IGNORE_INTERRUPT: "1" }, { claude: { stopGraceMs: 200 } });
    const ac = new AbortController();
    const r = request({ input: "[slow]", signal: ac.signal, onEvent: (e) => { if (e.type === "text") ac.abort(); } });
    const res = await driver.run(r.req);
    expect(res.finish).toBe("stopped");
  });

  it("returns an error with the CLI's stderr when it crashes", async () => {
    const { driver } = make();
    const res = await driver.run(request({ input: "[crash]" }).req);
    expect(res.finish).toBe("error");
    expect(res.error).toMatch(/something broke/);
  });

  it("steers a running turn through stdin", async () => {
    const { driver } = make({}, { claude: { steerSettleMs: 2_000 } });
    let sessionId = "";
    const r = request({
      input: "[steer]",
      onEvent: (e) => {
        if (e.type === "text" && e.delta === "first ") void driver.steer!(sessionId, "focus on tests");
      },
    });
    const { req } = r;
    const resumeId = "11111111-1111-4111-8111-111111111111";
    sessionId = resumeId;
    const res = await driver.run({ ...req, resumeSessionId: resumeId });
    expect(res.finish).toBe("stop");
    expect(r.text()).toContain("steered: focus on tests");
  });

  it("waits for a steer that the CLI runs as its next native turn", async () => {
    const { driver } = make({ FAKE_STEER_MODE: "next-turn" });
    const sessionId = "22222222-2222-4222-8222-222222222222";
    const r = request({
      input: "[steer]",
      resumeSessionId: sessionId,
      onEvent: (e) => {
        if (e.type === "text" && e.delta === "first ") void driver.steer!(sessionId, "and docs");
      },
    });
    const res = await driver.run(r.req);
    expect(res.finish).toBe("stop");
    expect(r.text()).toContain("after steer: and docs");
    expect(r.usageSum()).toEqual(res.usage);
    expect(res.usage.outputTokens).toBe(10);
  });

  it("tells the caller the session id as soon as the CLI confirms it, so a new session can be steered", async () => {
    const { driver } = make({}, { claude: { steerSettleMs: 2_000 } });
    let sessionId = "";
    const r = request({
      input: "[steer]",
      onSession: (id) => { sessionId = id; },
      onEvent: (e) => {
        if (e.type === "text" && e.delta === "first ") void driver.steer!(sessionId, "new session steer");
      },
    });
    const res = await driver.run(r.req);
    expect(res.sessionId).toBe(sessionId);
    expect(r.text()).toContain("steered: new session steer");
  });

  it("steers when the CLI echoes the steer on receipt and runs it as its next turn", async () => {
    const { driver } = make({ FAKE_STEER_MODE: "echo-first" }, { claude: { steerSettleMs: 1_000 } });
    let sessionId = "";
    const r = request({
      input: "[steer]",
      onSession: (id) => { sessionId = id; },
      onEvent: (e) => {
        if (e.type === "text" && e.delta === "first ") void driver.steer!(sessionId, "and docs");
      },
    });
    const res = await driver.run(r.req);
    expect(res.finish).toBe("stop");
    expect(r.text()).toContain("after steer: and docs");
    expect(r.usageSum()).toEqual(res.usage);
  });

  it("does not mix a steer turn the CLI starts after the run ended into the next run", async () => {
    const { driver, log } = make({ FAKE_STEER_MODE: "echo-first" }, { claude: { steerSettleMs: 1 } });
    let sessionId = "";
    const r = request({
      input: "[steer]",
      onSession: (id) => { sessionId = id; },
      onEvent: (e) => {
        if (e.type === "text" && e.delta === "first ") void driver.steer!(sessionId, "late");
      },
    });
    expect((await driver.run(r.req)).finish).toBe("stop");
    const first = readLog(log).find((e) => e.kind === "spawn")!.pid as number;
    expect(await waitUntil(() => !alive(first))).toBe(true);
    const next = request({ resumeSessionId: sessionId });
    expect((await driver.run(next.req)).finish).toBe("stop");
    expect(next.text()).toBe("Hello world");
    expect(readLog(log).filter((e) => e.kind === "spawn")).toHaveLength(2);
  });

  it("refuses to steer when no turn runs", async () => {
    const { driver } = make();
    await expect(driver.steer!("nope", "x")).rejects.toThrow();
  });

  it("reuses the warm process for the next turn of a session and keeps the system prompt stable", async () => {
    const { driver, log } = make();
    const first = await driver.run(request().req);
    const second = request({ resumeSessionId: first.sessionId!, system: "You are a careful tester. Today is Tuesday." });
    const res2 = await driver.run(second.req);
    expect(res2.finish).toBe("stop");
    const spawns = readLog(log).filter((e) => e.kind === "spawn");
    expect(spawns).toHaveLength(1);
    const userTexts = readLog(log).filter((e) => e.kind === "stdin" && e.msg.type === "user").map((e) => e.msg.message.content[0].text as string);
    expect(userTexts[0]).toBe("hello");
    expect(userTexts[1]).toContain("Today is Tuesday.");
    expect(userTexts[1]).toContain("<updated-instructions>");
    expect(userTexts[1]!.endsWith("hello")).toBe(true);

    const third = await driver.run(request({ resumeSessionId: first.sessionId!, system: "You are a careful tester. Today is Tuesday." }).req);
    expect(third.finish).toBe("stop");
    const texts = readLog(log).filter((e) => e.kind === "stdin" && e.msg.type === "user").map((e) => e.msg.message.content[0].text as string);
    expect(texts[2]).toBe("hello");
  });

  it("delivers changed instructions again when the CLI did not take the message", async () => {
    const { driver, log } = make();
    const first = await driver.run(request().req);
    const changed = { resumeSessionId: first.sessionId!, system: "Changed instructions" };
    const refused = await driver.run(request({ ...changed, input: "[reject]" }).req);
    expect(refused.finish).toBe("error");
    await driver.run(request(changed).req);
    const texts = readLog(log).filter((e) => e.kind === "stdin" && e.msg.type === "user").map((e) => e.msg.message.content[0].text as string);
    expect(texts[1]).toContain("<updated-instructions>");
    expect(texts[2]).toContain("<updated-instructions>");
    await driver.run(request(changed).req);
    const after = readLog(log).filter((e) => e.kind === "stdin" && e.msg.type === "user").map((e) => e.msg.message.content[0].text as string);
    expect(after[3]).toBe("hello");
  });

  it("counts only this turn's cost on an API key, also when a resumed process restores the running total", async () => {
    const db = Db.memory();
    const keyed = { ANTHROPIC_API_KEY: "sk-ant-secret", FAKE_API_KEY_SOURCE: "ANTHROPIC_API_KEY" };
    const cold = make(keyed, { db, claude: { useApiKey: true, keepAliveMs: 0 } });
    const first = await cold.driver.run(request().req);
    expect(first.usage.costUsd).toBeCloseTo(0.01);
    const resumed = await cold.driver.run(request({ resumeSessionId: first.sessionId! }).req);
    expect(resumed.usage.costUsd).toBeCloseTo(0.01);
    expect(readLog(cold.log).filter((e) => e.kind === "spawn")).toHaveLength(2);

    const warm = make(keyed, { claude: { useApiKey: true } });
    const a = await warm.driver.run(request().req);
    const b = await warm.driver.run(request({ resumeSessionId: a.sessionId! }).req);
    expect(b.usage.costUsd).toBeCloseTo(0.01);
    expect(readLog(warm.log).filter((e) => e.kind === "spawn")).toHaveLength(1);
  });

  it("keeps at most maxWarmProcesses idle CLI processes", async () => {
    const { driver, log } = make({}, { claude: { maxWarmProcesses: 1 } });
    const a = await driver.run(request().req);
    await driver.run(request().req);
    await driver.run(request({ resumeSessionId: a.sessionId! }).req);
    expect(readLog(log).filter((e) => e.kind === "spawn")).toHaveLength(3);
  });

  it("keeps no process warm with maxWarmProcesses 0, without throwing", async () => {
    const { driver, log } = make({}, { claude: { maxWarmProcesses: 0 } });
    const a = await driver.run(request().req);
    expect(a.finish).toBe("stop");
    expect((await driver.run(request({ resumeSessionId: a.sessionId! }).req)).finish).toBe("stop");
    expect(readLog(log).filter((e) => e.kind === "spawn")).toHaveLength(2);
  });

  it("resumes in a new process with the session's original system prompt when the warm one is gone", async () => {
    const db = Db.memory();
    const { driver, log } = make({}, { db, claude: { keepAliveMs: 0 } });
    const first = await driver.run(request().req);
    const r = request({ resumeSessionId: first.sessionId!, system: "Changed instructions", context: ["Recall: the user likes tea."] });
    await driver.run(r.req);
    const spawns = readLog(log).filter((e) => e.kind === "spawn");
    expect(spawns).toHaveLength(2);
    const argv = spawns[1]!.argv as string[];
    expect(argv[argv.indexOf("--resume") + 1]).toBe(first.sessionId);
    expect(argv[argv.indexOf("--append-system-prompt") + 1]).toBe("You are a careful tester.");
    const last = readLog(log).filter((e) => e.kind === "stdin" && e.msg.type === "user").at(-1)!.msg.message.content[0].text as string;
    expect(last.indexOf("Changed instructions")).toBeLessThan(last.indexOf("Recall: the user likes tea."));
    expect(last.endsWith("hello")).toBe(true);
  });

  it("does not hand provider API keys or TeamBot secrets to the CLI unless asked", async () => {
    const { driver, log } = make({ ANTHROPIC_API_KEY: "sk-ant-secret", TEAMBOT_VAULT_SECRET: "x", SECRET: "kept" });
    await driver.run(request().req);
    const spawn = readLog(log).find((e) => e.kind === "spawn")!;
    expect(spawn.env.ANTHROPIC_API_KEY).toBeNull();
    expect(spawn.env.SECRET).toBe("kept");

    const keyed = make({ ANTHROPIC_API_KEY: "sk-ant-secret", FAKE_API_KEY_SOURCE: "ANTHROPIC_API_KEY" }, { claude: { useApiKey: true } });
    const res = await keyed.driver.run(request().req);
    expect(readLog(keyed.log).find((e) => e.kind === "spawn")!.env.ANTHROPIC_API_KEY).toBe("sk-ant-secret");
    expect(res.usage.costUsd).toBeCloseTo(0.01);
  });

  it("warns on the bus when a TeamBot MCP server failed to start in the CLI", async () => {
    const db = Db.memory();
    const bus = new EventLog(db);
    const { driver } = make({ FAKE_MCP_FAIL: "teambot" }, { bus });
    await driver.run(request().req);
    expect(bus.since(0).some((e) => e.type === "system" && e.data.message.includes("teambot"))).toBe(true);
  });

  it("reports availability and login from the CLI itself", async () => {
    const { driver } = make();
    expect(await driver.available()).toMatchObject({ ok: true, loggedIn: true });
    const out = make({ FAKE_LOGGED_IN: "0" });
    expect(await out.driver.available()).toMatchObject({ ok: true, loggedIn: false });
    const missing = createClaudeCodeDriver({ env: { PATH: tempDir() }, claude: { cli: "claude-does-not-exist" } });
    expect(await missing.available()).toMatchObject({ ok: false });
    expect((await missing.run(request().req)).finish).toBe("error");
  });

  it("normalises tool names and windows", () => {
    expect(claudeToolId("mcp__team_bot__x__y", new Map([["team_bot", "team.bot"]]))).toBe("mcp:team.bot:x__y");
    expect(claudeToolId("Bash")).toBe("shell");
    expect(claudeToolId("Skill")).toBe("claude:Skill");
    expect(claudeWindow({ status: "allowed", rateLimitType: "five_hour", utilization: 42 }).window?.usedFraction).toBe(0.42);
    expect(claudeWindow({ status: "allowed", rateLimitType: "five_hour" }).window).toBeUndefined();
    expect(claudeWindow({ status: "rejected", isUsingOverage: true, rateLimitType: "five_hour" }).rejected).toBe(false);
  });
});
