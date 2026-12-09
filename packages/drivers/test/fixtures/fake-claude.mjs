// Fake `claude` CLI speaking the stream-json protocol, for tests. Never calls a model.
// Scenario keywords in the user message: [tool] [mcp] [todo] [limit] [slow] [steer] [crash] [ask] [subagent] [reject]
// total_cost_usd is the process's running total; with --resume it restores the session's last total (as the CLI does).
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const log = (entry) => process.env.FAKE_LOG && appendFileSync(process.env.FAKE_LOG, JSON.stringify(entry) + "\n");
const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};

if (argv[0] === "--version") {
  process.stdout.write("9.9.9 (Claude Code)\n");
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "status") {
  process.stdout.write(JSON.stringify({ loggedIn: process.env.FAKE_LOGGED_IN !== "0", authMethod: "claude.ai" }) + "\n");
  process.exit(process.env.FAKE_LOGGED_IN === "0" ? 1 : 0);
}

// One-shot print mode (`--output-format json`): the prompt on stdin, one JSON result on stdout. FAKE_ONESHOT (JSON)
// overrides fields of the result; "[limit]" in the prompt answers with a usage-limit error.
if (flag("--output-format") === "json") {
  let stdin = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d) => (stdin += d));
  process.stdin.on("end", () => {
    const systemFile = flag("--system-prompt-file");
    log({ kind: "oneshot", argv, cwd: process.cwd(), stdin, system: systemFile ? readFileSync(systemFile, "utf8") : null, env: { ENABLE_TOOL_SEARCH: process.env.ENABLE_TOOL_SEARCH ?? null, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null } });
    const limited = stdin.includes("[limit]");
    out({
      type: "result", subtype: "success", is_error: limited, num_turns: 1, session_id: "oneshot",
      result: limited ? "You've hit your usage limit · resets 5pm" : `echo: ${stdin}`,
      total_cost_usd: 0.0042, usage: { input_tokens: 12, output_tokens: 7, cache_read_input_tokens: 30, cache_creation_input_tokens: 0 },
      ...(process.env.FAKE_ONESHOT ? JSON.parse(process.env.FAKE_ONESHOT) : {}),
    });
    process.exit(0);
  });
} else {
  await streamMode();
}

async function streamMode() {
const sessionId = flag("--resume") ?? flag("--session-id") ?? "fake-session";
const mcpFile = flag("--mcp-config");
const mcp = mcpFile ? JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers : {};
log({ kind: "spawn", pid: process.pid, argv, mcp, env: { ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null, SECRET: process.env.SECRET ?? null, ENABLE_TOOL_SEARCH: process.env.ENABLE_TOOL_SEARCH ?? null } });

const costFile = process.env.FAKE_LOG ? `${process.env.FAKE_LOG}.cost.json` : undefined;
const costs = costFile && existsSync(costFile) ? JSON.parse(readFileSync(costFile, "utf8")) : {};
const cost = (flag("--resume") && costs[sessionId]) || { total: 0, model: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } };

let initSent = false;
let pendingPermission = null;
let pendingInterrupt = null;
let steerWaiter = null;
const queue = [];
let busy = false;
let msgSeq = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const usage = { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 };
const base = () => ({ session_id: sessionId, parent_tool_use_id: null });

function assistantText(text, streamed = true) {
  const id = `msg_${++msgSeq}`;
  if (streamed) {
    out({ type: "stream_event", event: { type: "message_start", message: { id } }, ...base() });
    for (const part of text.match(/.{1,6}/gs) ?? []) {
      out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } }, ...base() });
    }
  }
  out({ type: "assistant", message: { id, role: "assistant", content: [{ type: "text", text }], usage }, ...base() });
}

function toolUse(name, input) {
  const id = `msg_${++msgSeq}`;
  const toolId = `toolu_${msgSeq}`;
  out({ type: "assistant", message: { id, role: "assistant", content: [{ type: "tool_use", id: toolId, name, input }], usage }, ...base() });
  return toolId;
}

function result(extra = {}) {
  cost.total = Math.round((cost.total + 0.01) * 1e6) / 1e6;
  cost.model.inputTokens += usage.input_tokens;
  cost.model.outputTokens += usage.output_tokens;
  cost.model.cacheReadInputTokens += usage.cache_read_input_tokens;
  cost.model.cacheCreationInputTokens += usage.cache_creation_input_tokens;
  if (costFile) {
    const all = existsSync(costFile) ? JSON.parse(readFileSync(costFile, "utf8")) : {};
    all[sessionId] = cost;
    writeFileSync(costFile, JSON.stringify(all));
  }
  out({
    type: "result", subtype: "success", is_error: false, result: "ok", total_cost_usd: cost.total,
    modelUsage: { "claude-fake": { ...cost.model, costUSD: cost.total } }, usage, ...base(), ...extra,
  });
}

function askPermission(tool_name, input, tool_use_id) {
  const request_id = `perm_${++msgSeq}`;
  out({ type: "control_request", request_id, request: { subtype: "can_use_tool", tool_name, input, tool_use_id } });
  return new Promise((resolve) => { pendingPermission = { request_id, resolve }; });
}

async function turn(text) {
  if (text.includes("[reject]")) {
    out({ type: "result", subtype: "error_during_execution", is_error: true, result: "API Error: 500 overloaded", usage: { input_tokens: 0, output_tokens: 0 }, ...base() });
    return;
  }
  if (!initSent) {
    initSent = true;
    out({
      type: "system", subtype: "init", ...base(), apiKeySource: process.env.FAKE_API_KEY_SOURCE ?? "none",
      model: flag("--model") ?? "claude-fake", permissionMode: flag("--permission-mode"),
      mcp_servers: Object.keys(mcp).map((name) => ({ name, status: process.env.FAKE_MCP_FAIL === name ? "failed" : "connected" })),
    });
  }
  if (process.env.FAKE_RATE_LIMIT) out({ type: "rate_limit_event", rate_limit_info: JSON.parse(process.env.FAKE_RATE_LIMIT), ...base() });
  if (text.includes("[crash]")) {
    process.stderr.write("fatal: something broke\n");
    process.exit(3);
  }
  if (text.includes("[limit]")) {
    out({ type: "rate_limit_event", rate_limit_info: { status: "rejected", rateLimitType: "five_hour", resetsAt: 2_000_000_000 }, ...base() });
    out({ type: "assistant", message: { id: `msg_${++msgSeq}`, role: "assistant", content: [{ type: "text", text: "You've hit your usage limit · resets 5pm" }] }, error: "rate_limit", is_api_error_message: true, ...base() });
    out({ type: "result", subtype: "success", is_error: true, result: "You've hit your usage limit · resets 5pm", usage: { input_tokens: 0, output_tokens: 0 }, ...base() });
    return;
  }
  if (text.includes("[tool]") || text.includes("[ask]")) {
    const name = text.includes("[ask]") ? "AskUserQuestion" : "Bash";
    const input = name === "Bash" ? { command: "echo hi", description: "Print hi" } : { questions: [] };
    const id = toolUse(name, input);
    const answer = await askPermission(name, input, id);
    log({ kind: "permission", tool: name, answer });
    const allowed = answer.behavior === "allow";
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: allowed ? "hi" : answer.message, is_error: !allowed }] }, ...base() });
    assistantText(allowed ? "ran it" : "was denied");
    result();
    return;
  }
  if (text.includes("[mcp]")) {
    const id = toolUse("mcp__teambot__memory_search", { query: "x" });
    if (process.env.FAKE_ASK_MCP === "1") log({ kind: "permission", tool: "mcp__teambot__memory_search", answer: await askPermission("mcp__teambot__memory_search", { query: "x" }, id) });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text: "found" }] }] }, ...base() });
    assistantText("searched");
    result();
    return;
  }
  if (text.includes("[subagent]")) {
    const task = toolUse("Task", { description: "look around", prompt: "list files" });
    const sub = { session_id: sessionId, parent_tool_use_id: task };
    out({ type: "assistant", message: { id: "msg_sub1", role: "assistant", content: [{ type: "text", text: "SUBAGENT TEXT" }, { type: "tool_use", id: "toolu_sub1", name: "Bash", input: { command: "ls" } }], usage: { input_tokens: 7, output_tokens: 3 } }, ...sub });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_sub1", content: "a.txt" }] }, ...sub });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: task, content: "found a.txt" }] }, ...base() });
    assistantText("done");
    result();
    return;
  }
  if (text.includes("[todo]")) {
    const id = toolUse("TodoWrite", { todos: [{ content: "Read", status: "completed", activeForm: "Reading" }, { content: "Write", status: "pending", activeForm: "Writing" }] });
    out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] }, ...base() });
    assistantText("planned");
    result();
    return;
  }
  if (text.includes("[slow]")) {
    out({ type: "stream_event", event: { type: "message_start", message: { id: `msg_${++msgSeq}` } }, ...base() });
    out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "working" } }, ...base() });
    if (process.env.FAKE_IGNORE_INTERRUPT === "1") return new Promise(() => {});
    await new Promise((resolve) => { pendingInterrupt = resolve; });
    out({ type: "result", subtype: "error_during_execution", is_error: true, result: "interrupted", usage, ...base() });
    return;
  }
  if (text.includes("[steer]")) {
    out({ type: "stream_event", event: { type: "message_start", message: { id: `msg_${++msgSeq}` } }, ...base() });
    out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "first " } }, ...base() });
    const steer = await Promise.race([new Promise((r) => { steerWaiter = r; }), sleep(3000).then(() => null)]);
    steerWaiter = null;
    if (steer && process.env.FAKE_STEER_MODE === "echo-first") {
      out({ type: "user", message: steer.message, isReplay: true, uuid: steer.uuid, ...base() });
      assistantText("first done", false);
      result();
      await sleep(50);
      assistantText(`after steer: ${steer.message.content[0].text}`);
      result();
      return;
    }
    if (steer && process.env.FAKE_STEER_MODE === "next-turn") {
      assistantText("first done", false);
      result();
      await sleep(50);
      out({ type: "user", message: steer.message, isReplay: true, uuid: steer.uuid, ...base() });
      assistantText(`after steer: ${steer.message.content[0].text}`);
      result();
      return;
    }
    if (steer) out({ type: "user", message: steer.message, isReplay: true, uuid: steer.uuid, ...base() });
    assistantText(steer ? `steered: ${steer.message.content[0].text}` : "no steer");
    result();
    return;
  }
  if (text.includes("[thinking]")) {
    out({ type: "assistant", message: { id: `msg_${++msgSeq}`, role: "assistant", content: [{ type: "thinking", thinking: "hmm" }, { type: "text", text: "unstreamed" }], usage }, ...base() });
    result();
    return;
  }
  assistantText("Hello world");
  result();
}

async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length) {
    const msg = queue.shift();
    const text = msg.message.content.map((c) => c.text ?? "").join("");
    if (!text.includes("[reject]")) out({ type: "user", message: msg.message, isReplay: true, uuid: msg.uuid, ...base() });
    await turn(text);
  }
  busy = false;
}

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ kind: "stdin", msg });
  if (msg.type === "control_response" && pendingPermission && msg.response.request_id === pendingPermission.request_id) {
    const p = pendingPermission;
    pendingPermission = null;
    p.resolve(msg.response.response);
    return;
  }
  if (msg.type === "control_request" && msg.request.subtype === "interrupt") {
    out({ type: "control_response", response: { subtype: "success", request_id: msg.request_id } });
    pendingInterrupt?.();
    pendingInterrupt = null;
    return;
  }
  if (msg.type === "user") {
    if (busy && steerWaiter) {
      const w = steerWaiter;
      steerWaiter = null;
      w(msg);
      return;
    }
    queue.push(msg);
    void pump();
  }
}).on("close", () => process.exit(0));
}
