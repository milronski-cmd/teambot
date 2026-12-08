// Fake `codex app-server` speaking JSON-RPC over stdio, for tests. Never calls a model.
// Scenario keywords in the turn input: [tool] [edit] [mcp] [plan] [limit] [slow] [steer] [crash]
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const log = (entry) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\n");
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const notify = (method, params) => send({ jsonrpc: "2.0", method, params });

if (argv[0] === "--version") {
  process.stdout.write("codex-cli 9.9.9\n");
  process.exit(0);
}
if (argv[0] === "login" && argv[1] === "status") {
  const ok = process.env.FAKE_LOGGED_IN !== "0";
  process.stdout.write(ok ? "Logged in using ChatGPT\n" : "Not logged in\n");
  process.exit(ok ? 0 : 1);
}
log({ kind: "spawn", pid: process.pid, argv, env: { OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null } });

let nextId = 1000;
const waiting = new Map();
let interrupt = null;
let steer = null;
let turnSeq = 0;
let total = { inputTokens: 500, outputTokens: 50, cachedInputTokens: 400 };
const threads = new Set(["known-thread"]);

const request = (method, params) => {
  const id = nextId++;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runTurn(threadId, turnId, text) {
  const base = { threadId, turnId };
  notify("turn/started", { threadId, turn: { id: turnId, status: "inProgress" } });
  if (text.includes("[crash]")) {
    process.stderr.write("codex panicked\n");
    process.exit(4);
  }
  if (text.includes("[limit]")) {
    notify("error", { ...base, error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" }, willRetry: false });
    notify("turn/completed", { threadId, turn: { id: turnId, status: "failed", error: { message: "You've hit your usage limit.", codexErrorInfo: "usageLimitExceeded" } } });
    return;
  }
  if (text.includes("[tool]")) {
    const item = { type: "commandExecution", id: "cmd1", command: "npm test", cwd: "/w", status: "inProgress" };
    notify("item/started", { ...base, item });
    const answer = await request("item/commandExecution/requestApproval", { ...base, itemId: "cmd1", command: "npm test", cwd: "/w", reason: "run tests" });
    log({ kind: "approval", answer });
    const ok = answer.decision === "accept";
    notify("item/completed", { ...base, item: { ...item, status: ok ? "completed" : "declined", aggregatedOutput: ok ? "pass" : "", exitCode: ok ? 0 : null } });
  }
  if (text.includes("[edit]")) {
    const item = { type: "fileChange", id: "fc1", changes: [{ path: "a.txt", kind: "add", diff: "+x" }], status: "inProgress" };
    notify("item/started", { ...base, item });
    const answer = await request("item/fileChange/requestApproval", { ...base, itemId: "fc1", reason: "write a.txt" });
    log({ kind: "approval", answer });
    notify("item/completed", { ...base, item: { ...item, status: answer.decision === "accept" ? "completed" : "declined" } });
  }
  if (text.includes("[mcp]")) {
    const item = { type: "mcpToolCall", id: "mcp1", server: "teambot", tool: "memory_search", arguments: { query: "x" }, status: "inProgress" };
    notify("item/started", { ...base, item });
    notify("item/completed", { ...base, item: { ...item, status: "completed", result: { content: [{ type: "text", text: "found" }] } } });
  }
  if (text.includes("[plan]")) {
    notify("turn/plan/updated", { ...base, plan: [{ step: "Inspect", status: "completed" }, { step: "Fix", status: "inProgress" }] });
  }
  if (text.includes("[slow]")) {
    notify("item/agentMessage/delta", { ...base, itemId: "m0", delta: "working" });
    await new Promise((r) => { interrupt = r; });
    notify("turn/completed", { threadId, turn: { id: turnId, status: "interrupted" } });
    return;
  }
  let reply = "Hello from Codex";
  if (text.includes("[steer]")) {
    notify("item/agentMessage/delta", { ...base, itemId: "m0", delta: "first " });
    const s = await Promise.race([new Promise((r) => { steer = r; }), sleep(3000).then(() => null)]);
    reply = s ? `steered: ${s}` : "no steer";
  }
  // A helper thread's events must be ignored.
  notify("item/agentMessage/delta", { threadId: "other-thread", turnId: "x", itemId: "zz", delta: "NOISE" });
  for (const part of reply.match(/.{1,5}/gs)) notify("item/agentMessage/delta", { ...base, itemId: "m1", delta: part });
  notify("item/completed", { ...base, item: { type: "agentMessage", id: "m1", text: reply } });
  notify("item/completed", { ...base, item: { type: "agentMessage", id: "m2", text: "unstreamed tail" } });
  total = { inputTokens: total.inputTokens + 120, outputTokens: total.outputTokens + 30, cachedInputTokens: total.cachedInputTokens + 100 };
  notify("thread/tokenUsage/updated", { ...base, tokenUsage: { total, last: { inputTokens: 120, outputTokens: 30, cachedInputTokens: 100 } } });
  notify("account/rateLimits/updated", { rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 2_000_000_000 }, secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: 2_000_500_000 } } });
  notify("turn/completed", { threadId, turn: { id: turnId, status: "completed" } });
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
  switch (msg.method) {
    case "initialize":
      if (process.env.FAKE_INIT_ERROR === "1") return fail(-32603, "initialize failed");
      return reply({ userAgent: "codex/9.9.9" });
    case "initialized":
      return;
    case "thread/start": {
      if (process.env.FAKE_SLOW_SESSION) await sleep(Number(process.env.FAKE_SLOW_SESSION));
      const id = `thread-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
      threads.add(id);
      // Usage the process carried in before this turn must not count.
      notify("thread/tokenUsage/updated", { threadId: id, tokenUsage: { total, last: total } });
      return reply({ thread: { id }, model: msg.params.model ?? "gpt-fake" });
    }
    case "thread/resume":
      if (!threads.has(msg.params.threadId)) return fail(-32600, `thread not found: ${msg.params.threadId}`);
      return reply({ thread: { id: msg.params.threadId } });
    case "turn/start": {
      const turnId = `turn-${++turnSeq}`;
      reply({ turn: { id: turnId, status: "inProgress", items: [] } });
      void runTurn(msg.params.threadId, turnId, msg.params.input.map((i) => i.text ?? "").join(""));
      return;
    }
    case "turn/interrupt":
      reply({});
      interrupt?.();
      return;
    case "turn/steer":
      if (!steer) return fail(-32600, "no active turn");
      reply({});
      steer(msg.params.input[0].text);
      steer = null;
      return;
    case "account/rateLimits/read":
      return reply({ rateLimits: { primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 2_000_000_000 }, secondary: null, planType: "plus" } });
    default:
      return fail(-32601, `unknown method ${msg.method}`);
  }
}).on("close", () => process.exit(0));
