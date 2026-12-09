// Fake ACP agent (JSON-RPC 2.0 over stdio), for tests. Never calls a model.
// Scenario keywords in the prompt: [tool] [noopts] [mcp] [mcpperm] [native-teambot] [plan] [slow] [steer] [limit] [crash] [reject]
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const log = (entry) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (argv.includes("--version")) {
  process.stdout.write("fake-acp 1.2.3\n");
  process.exit(0);
}
log({ kind: "spawn", argv, env: { GEMINI_API_KEY: process.env.GEMINI_API_KEY ?? null } });

let nextId = 5000;
let sessions = 0;
const waiting = new Map();
let cancel = null;
let steer = null;
const update = (sessionId, u, meta) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u, ...(meta ? { _meta: meta } : {}) } });
const chunk = (sessionId, text) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const request = (method, params) => {
  const id = nextId++;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
};

async function prompt(sessionId, text) {
  if (text.startsWith("/steer ")) {
    const s = text.slice(7);
    chunk(sessionId, `⏩ Steer queued for the active turn: ${s}`);
    steer?.(s);
    steer = null;
    return { stopReason: "end_turn" };
  }
  if (text.includes("[crash]")) {
    process.stderr.write("acp agent crashed\n");
    process.exit(5);
  }
  if (text.includes("[reject]")) throw Object.assign(new Error("Internal error: prompt rejected"), { code: -32603 });
  if (text.includes("[limit]")) throw Object.assign(new Error("Quota exceeded: usage limit reached"), { code: -32000 });
  if (text.includes("[tool]") || text.includes("[noopts]")) {
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Run npm test", kind: "execute", status: "pending", rawInput: { command: "npm test" } });
    const options = text.includes("[noopts]")
      ? [{ optionId: "x", name: "Something", kind: "other" }]
      : [{ optionId: "always", name: "Always", kind: "allow_always" }, { optionId: "once", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }];
    const answer = await request("session/request_permission", { sessionId, toolCall: { toolCallId: "t1", title: "Run npm test", kind: "execute", rawInput: { command: "npm test" } }, options });
    log({ kind: "permission", answer });
    const ok = answer.outcome.outcome === "selected" && answer.outcome.optionId !== "no";
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: ok ? "completed" : "failed", rawOutput: ok ? { stdout: "pass" } : { error: "denied" } });
  }
  if (text.includes("[mcpperm]") || text.includes("[native-teambot]")) {
    const toolCall = text.includes("[mcpperm]")
      ? { toolCallId: "p1", title: "mcp__teambot__memory_search", kind: "other", rawInput: { query: "x" } }
      : { toolCallId: "p1", title: "teambot.md", kind: "edit", rawInput: { path: "teambot.md" } };
    update(sessionId, { sessionUpdate: "tool_call", ...toolCall, status: "pending" });
    const answer = await request("session/request_permission", { sessionId, toolCall, options: [{ optionId: "once", name: "Allow", kind: "allow_once" }, { optionId: "no", name: "Reject", kind: "reject_once" }] });
    log({ kind: "permission", answer });
  }
  if (text.includes("[mcp]")) {
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "m1", title: "mcp__teambot__memory_search", kind: "other", status: "completed", rawInput: { query: "x" }, rawOutput: { hits: 1 } });
  }
  if (text.includes("[plan]")) {
    update(sessionId, { sessionUpdate: "plan", entries: [{ content: "Look", priority: "high", status: "completed" }, { content: "Do", priority: "medium", status: "in_progress" }] });
  }
  if (text.includes("[slow]")) {
    chunk(sessionId, "working");
    await new Promise((r) => { cancel = r; });
    return { stopReason: "cancelled" };
  }
  let reply = "from ACP";
  if (text.includes("[steer]")) {
    if (process.env.FAKE_STEER === "command") update(sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "steer", description: "steer" }] });
    chunk(sessionId, "first ");
    const s = await Promise.race([new Promise((r) => { steer = r; }), sleep(3000).then(() => null)]);
    reply = s ? `steered: ${s}` : "no steer";
  }
  update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
  chunk(sessionId, "Hello ");
  chunk(sessionId, reply);
  return { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 20, cachedReadTokens: 50, totalTokens: 270 } };
}

createInterface({ input: process.stdin }).on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ kind: "in", msg });
  if (msg.id !== undefined && !msg.method) {
    waiting.get(msg.id)?.(msg.result);
    waiting.delete(msg.id);
    return;
  }
  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => send({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  const p = msg.params ?? {};
  switch (msg.method) {
    case "initialize":
      return reply({
        protocolVersion: 1,
        agentCapabilities: { loadSession: process.env.FAKE_NO_LOAD !== "1", mcpCapabilities: { http: process.env.FAKE_HTTP === "1" } },
        authMethods: [],
        ...(process.env.FAKE_STEER === "request" ? { _meta: { steering: { supported: true } } } : {}),
      });
    case "session/new":
      if (process.env.FAKE_SLOW_SESSION) await sleep(Number(process.env.FAKE_SLOW_SESSION));
      return reply({ sessionId: `acp-sess-${++sessions}` });
    case "session/load":
      if (p.sessionId !== "known-acp" && !String(p.sessionId).startsWith("acp-sess-")) return fail(-32002, `Session "${p.sessionId}" not found`);
      update(p.sessionId, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "old question" } });
      update(p.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "OLD" } }, { isReplay: true });
      return reply({});
    case "session/set_model":
      if (process.env.FAKE_NO_SET_MODEL === "1") return fail(-32601, "method not found");
      return reply({});
    case "session/cancel":
      cancel?.();
      return;
    case "_session/steering":
      if (!steer) return reply({ outcome: "promptRequired" });
      steer(p.prompt[0].text);
      steer = null;
      return reply({ outcome: "steered" });
    case "session/prompt":
      try {
        return reply(await prompt(p.sessionId, p.prompt.map((b) => b.text ?? "").join("")));
      } catch (err) {
        return fail(err.code ?? -32000, err.message);
      }
    default:
      return fail(-32601, `method not found: ${msg.method}`);
  }
}).on("close", () => process.exit(0));
