import { afterEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { Db, EventLog } from "@teambot/store";
import { acpMcpServers, acpPromptUsage, acpToolId, createAcpDriver } from "../src/acp.ts";
import type { AcpAgentConfig, ExternalAgentDriver } from "../src/types.ts";
import { teamBotMount } from "../src/shared.ts";
import { nodeLaunch, readLog, request, teambotHttp, teambotMcp, tempDir, waitUntil } from "./helpers.ts";

const drivers: ExternalAgentDriver[] = [];
afterEach(async () => {
  await Promise.all(drivers.splice(0).map((d) => d.close()));
});

function make(env: Record<string, string> = {}, agent: Partial<AcpAgentConfig> = {}, deps: { db?: Db; bus?: EventLog } = {}) {
  const log = join(tempDir(), "log.jsonl");
  const driver = createAcpDriver({
    env: { ...process.env, FAKE_LOG: log, ...env },
    ...deps,
    agent: { name: "fake", label: "Fake ACP", command: "fake-acp", launch: nodeLaunch("fake-acp.mjs"), args: ["--acp"], ...agent },
  });
  drivers.push(driver);
  return { driver, log };
}

const inbound = (log: string, method: string) => readLog(log).filter((e) => e.kind === "in" && e.msg.method === method).map((e) => e.msg.params);

describe("acp driver", () => {
  it("opens a session with TeamBot's MCP servers and puts the instructions first in the first prompt", async () => {
    const { driver, log } = make();
    expect(driver.id).toBe("acp:fake");
    const r = request({ context: ["Recall: deadline is Friday."] });
    const res = await driver.run(r.req);
    expect(res).toMatchObject({ finish: "stop", sessionId: "acp-sess-1" });
    expect(r.text()).toBe("Hello from ACP");
    expect(r.events).toContainEqual({ type: "reasoning", delta: "thinking" });
    expect(inbound(log, "session/new")[0].mcpServers).toEqual([{ name: "teambot", command: "node", args: ["teambot-mcp.js"], env: [{ name: "TEAMBOT_MCP_TOKEN", value: "tok-123" }] }]);
    const text = inbound(log, "session/prompt")[0].prompt[0].text as string;
    expect(text.startsWith("<instructions>\nYou are a careful tester.\n</instructions>")).toBe(true);
    expect(text.indexOf("Recall: deadline is Friday.")).toBeGreaterThan(text.indexOf("</instructions>"));
    expect(text.endsWith("hello")).toBe(true);
    expect(res.usage).toEqual({ inputTokens: 250, outputTokens: 20, cachedInputTokens: 50, costUsd: 0 });
    expect(r.usageSum()).toEqual(res.usage);
  });

  it("asks onPermission and picks the allow_once option (fail closed otherwise)", async () => {
    const { driver, log } = make();
    const ok = request({ input: "[tool]" });
    await driver.run(ok.req);
    expect(ok.permissions).toEqual([{ toolId: "shell", input: { command: "npm test" }, description: "npm test" }]);
    expect(ok.events).toContainEqual({ type: "tool-result", callId: "t1", output: { stdout: "pass" } });

    const no = request({ input: "[tool]", onPermission: async () => false });
    await driver.run(no.req);
    const odd = request({ input: "[noopts]" });
    await driver.run(odd.req);
    expect(readLog(log).filter((e) => e.kind === "permission").map((e) => e.answer.outcome)).toEqual([
      { outcome: "selected", optionId: "once" },
      { outcome: "selected", optionId: "no" },
      { outcome: "cancelled" },
    ]);
  });

  it("pre-approves TeamBot's MCP tools, but asks for a native edit of a file named like the server", async () => {
    const { driver, log } = make();
    const mcp = request({ input: "[mcpperm]" });
    await driver.run(mcp.req);
    expect(mcp.permissions).toHaveLength(0);
    const native = request({ input: "[native-teambot]", onPermission: async () => false });
    await driver.run(native.req);
    expect(native.events).toContainEqual({ type: "tool-call", callId: "p1", toolId: "edit", input: { path: "teambot.md" } });
    expect(readLog(log).filter((e) => e.kind === "permission").map((e) => e.answer.outcome)).toEqual([
      { outcome: "selected", optionId: "once" },
      { outcome: "selected", optionId: "no" },
    ]);
  });

  it("uses TeamBot's stdio entry for an agent without HTTP MCP, the HTTP one for an agent with it, and warns about neither", async () => {
    const bus = new EventLog(Db.memory());
    const plain = make({}, {}, { bus });
    await plain.driver.run(request({ mcpServers: [teambotHttp, teambotMcp] }).req);
    expect(inbound(plain.log, "session/new")[0].mcpServers).toEqual([expect.objectContaining({ name: "teambot", command: "node" })]);
    const http = make({ FAKE_HTTP: "1" }, {}, { bus });
    await http.driver.run(request({ mcpServers: [teambotHttp, teambotMcp] }).req);
    expect(inbound(http.log, "session/new")[0].mcpServers).toEqual([expect.objectContaining({ type: "http", name: "teambot", url: "http://127.0.0.1:4849/mcp" })]);
    expect(bus.since(0).filter((e) => e.type === "system")).toEqual([]);
  });

  it("warns once when TeamBot's server is only reachable over HTTP and the agent has no HTTP MCP", async () => {
    const bus = new EventLog(Db.memory());
    const { driver, log } = make({}, {}, { bus });
    await driver.run(request({ mcpServers: [teambotHttp] }).req);
    await driver.run(request({ mcpServers: [teambotHttp] }).req);
    expect(inbound(log, "session/new")[0].mcpServers).toEqual([]);
    expect(bus.since(0).filter((e) => e.type === "system" && e.data.message.includes("HTTP"))).toHaveLength(1);
  });

  it("delivers changed instructions again when the agent refused the prompt", async () => {
    const { driver, log } = make();
    const first = await driver.run(request().req);
    const changed = { resumeSessionId: first.sessionId!, system: "Changed instructions" };
    expect((await driver.run(request({ ...changed, input: "[reject]" }).req)).finish).toBe("error");
    await driver.run(request(changed).req);
    const texts = inbound(log, "session/prompt").map((p) => p.prompt[0].text as string);
    expect(texts[1]).toContain("<updated-instructions>");
    expect(texts[2]).toContain("<updated-instructions>");
    await driver.run(request(changed).req);
    expect(inbound(log, "session/prompt")[3].prompt[0].text).toBe("hello");
  });

  it("maps MCP calls back to TeamBot ids and plans", async () => {
    const { driver } = make();
    const r = request({ input: "[mcp][plan]" });
    await driver.run(r.req);
    expect(r.events).toContainEqual({ type: "tool-call", callId: "m1", toolId: "mcp:teambot:memory_search", input: { query: "x" } });
    expect(r.events).toContainEqual({ type: "tool-result", callId: "m1", output: { hits: 1 } });
    expect(r.events).toContainEqual({ type: "plan", items: [{ title: "Look", done: true }, { title: "Do", done: false }] });
  });

  it("cancels on stop", async () => {
    const { driver, log } = make();
    const ac = new AbortController();
    const r = request({ input: "[slow]", signal: ac.signal, onEvent: (e) => { if (e.type === "text") ac.abort(); } });
    const res = await driver.run(r.req);
    expect(res.finish).toBe("stopped");
    expect(inbound(log, "session/cancel")).toEqual([{ sessionId: "acp-sess-1" }]);
  });

  it("does not send the prompt when stopped while the session is being opened", async () => {
    const { driver, log } = make({ FAKE_SLOW_SESSION: "400" });
    const ac = new AbortController();
    const r = request({ signal: ac.signal });
    const run = driver.run(r.req);
    expect(await waitUntil(() => inbound(log, "session/new").length > 0)).toBe(true);
    ac.abort();
    const res = await run;
    expect(res.finish).toBe("stopped");
    expect(inbound(log, "session/prompt")).toEqual([]);
    expect(r.events).toEqual([]);
  });

  it("warns once, not on every turn, about an agent that cannot resume sessions", async () => {
    const bus = new EventLog(Db.memory());
    const { driver } = make({ FAKE_NO_LOAD: "1" }, {}, { bus });
    const first = await driver.run(request().req);
    const second = await driver.run(request({ resumeSessionId: first.sessionId! }).req);
    await driver.run(request({ resumeSessionId: second.sessionId! }).req);
    expect(bus.since(0).filter((e) => e.type === "system")).toHaveLength(1);
  });

  it("loads a known session without replaying its history and without repeating the instructions", async () => {
    const db = Db.memory();
    const { driver, log } = make({}, {}, { db });
    const first = await driver.run(request().req);
    expect(first.sessionId).toBe("acp-sess-1");
    db.run("UPDATE drivers_sessions SET session_id = 'known-acp' WHERE session_id = 'acp-sess-1'");
    const r = request({ resumeSessionId: "known-acp" });
    const res = await driver.run(r.req);
    expect(res.sessionId).toBe("known-acp");
    expect(r.text()).not.toContain("OLD");
    expect(inbound(log, "session/load")[0]).toMatchObject({ sessionId: "known-acp", mcpServers: [expect.objectContaining({ name: "teambot" })] });
    expect(inbound(log, "session/prompt").at(-1).prompt[0].text).toBe("hello");
  });

  it("starts a new session (with instructions) when the agent cannot load the old one", async () => {
    const db = Db.memory();
    const bus = new EventLog(db);
    const { driver, log } = make({ FAKE_NO_LOAD: "1" }, {}, { db, bus });
    const res = await driver.run(request({ resumeSessionId: "whatever" }).req);
    expect(res.finish).toBe("stop");
    expect(inbound(log, "session/prompt")[0].prompt[0].text).toContain("<instructions>");
    expect(bus.since(0).some((e) => e.type === "system" && e.data.level === "warn")).toBe(true);
  });

  it("selects models through argv or session/set_model, and fails loudly when it cannot", async () => {
    const argvAgent = make({}, { modelArgs: ["-m", "{model}"] });
    await argvAgent.driver.run(request({ model: "big-model" }).req);
    expect(readLog(argvAgent.log).find((e) => e.kind === "spawn")!.argv).toEqual(["--acp", "-m", "big-model"]);

    const rpc = make();
    await rpc.driver.run(request({ model: "big-model" }).req);
    expect(inbound(rpc.log, "session/set_model")).toEqual([{ sessionId: "acp-sess-1", modelId: "big-model" }]);

    const none = make({ FAKE_NO_SET_MODEL: "1" });
    const res = await none.driver.run(request({ model: "big-model" }).req);
    expect(res.finish).toBe("error");
    expect(res.error).toMatch(/big-model/);
  });

  it("steers through the agent's steering request", async () => {
    const { driver } = make({ FAKE_STEER: "request" });
    let sid = "";
    const r = request({ input: "[steer]", onSession: (s) => { sid = s; }, onEvent: (e) => { if (e.type === "text" && e.delta === "first ") void driver.steer!(sid, "shorter"); } });
    await driver.run(r.req);
    expect(r.text()).toContain("steered: shorter");
  });

  it("steers through an advertised /steer command and hides the agent's acknowledgement", async () => {
    const { driver } = make({ FAKE_STEER: "command" });
    let sid = "";
    const r = request({ input: "[steer]", onSession: (s) => { sid = s; }, onEvent: (e) => { if (e.type === "text" && e.delta === "first ") void driver.steer!(sid, "add tests"); } });
    await driver.run(r.req);
    expect(r.text()).toContain("steered: add tests");
    expect(r.text()).not.toContain("Steer queued");
  });

  it("refuses to steer an agent without a steering mechanism", async () => {
    const { driver } = make();
    let sid = "";
    let refused: unknown;
    const r = request({ input: "[steer]", onSession: (s) => { sid = s; }, onEvent: (e) => { if (e.type === "text" && e.delta === "first ") driver.steer!(sid, "x").catch((err) => { refused = err; }); } });
    await driver.run(r.req);
    expect(refused).toBeInstanceOf(Error);
  });

  it("maps quota errors to finish=limit and crashes to errors with stderr", async () => {
    const { driver } = make();
    expect(await driver.run(request({ input: "[limit]" }).req)).toMatchObject({ finish: "limit" });
    const crash = await driver.run(request({ input: "[crash]" }).req);
    expect(crash.finish).toBe("error");
    expect(crash.error).toMatch(/acp agent crashed/);
  });

  it("keeps only the provider keys an agent is allowed", async () => {
    const strip = make({ GEMINI_API_KEY: "g-secret" });
    await strip.driver.run(request().req);
    expect(readLog(strip.log).find((e) => e.kind === "spawn")!.env.GEMINI_API_KEY).toBeNull();
    const keep = make({ GEMINI_API_KEY: "g-secret" }, { keepEnv: ["GEMINI_API_KEY"] });
    await keep.driver.run(request().req);
    expect(readLog(keep.log).find((e) => e.kind === "spawn")!.env.GEMINI_API_KEY).toBe("g-secret");
  });

  it("reports availability", async () => {
    expect(await make().driver.available()).toEqual({ ok: true, detail: "fake-acp 1.2.3" });
    const missing = createAcpDriver({ env: { PATH: tempDir() }, agent: { name: "nope", command: "nope-acp-cli" } });
    expect((await missing.available()).ok).toBe(false);
  });

  it("helpers: TeamBot's server in ACP's shape, strict tool ids, prompt usage", () => {
    expect(acpMcpServers(teamBotMount([teambotMcp, teambotHttp], { http: true }))).toEqual([
      { type: "http", name: "teambot", url: "http://127.0.0.1:4849/mcp", headers: [{ name: "authorization", value: "Bearer tok-123" }] },
    ]);
    expect(acpMcpServers(teamBotMount([teambotHttp], { http: false }))).toEqual([]);
    const servers = new Set(["teambot"]);
    expect(acpToolId({ kind: "edit", title: "Write a.txt" }, servers)).toBe("edit");
    expect(acpToolId({ kind: "other", title: "teambot/ask_user" }, servers)).toBe("mcp:teambot:ask_user");
    expect(acpToolId({ kind: "other", title: "mcp__teambot__mcp__github__create" }, servers)).toBe("mcp:teambot:mcp__github__create");
    expect(acpToolId({ title: "teambot_memory_search" }, servers)).toBe("mcp:teambot:memory_search");
    expect(acpToolId({ kind: "edit", title: "teambot.md" }, servers)).toBe("edit");
    expect(acpToolId({ kind: "other", title: "teambot_notes.txt" }, servers)).toBe("acp:teambot_notes.txt");
    expect(acpToolId({ kind: "other", title: "teambot.md" }, servers)).toBe("acp:teambot.md");
    expect(acpToolId({ kind: "execute", title: "mcp__teambot__x" }, servers)).toBe("shell");
    expect(acpToolId({ kind: "other", title: "mcp__teambot__x; rm -rf ." }, servers)).toBe("acp:mcp__teambot__x; rm -rf .");
    expect(acpToolId({ kind: "other", title: "mcp__github__x" }, servers)).toBe("acp:mcp__github__x");
    expect(acpPromptUsage({ _meta: { inputTokens: 10, outputTokens: 2 } })).toEqual({ inputTokens: 10, outputTokens: 2, cachedInputTokens: 0 });
    expect(acpPromptUsage({ stopReason: "end_turn" })).toBeUndefined();
  });
});
