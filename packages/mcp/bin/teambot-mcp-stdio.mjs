// @ts-check
// stdio entry for TeamBot's MCP server: an agent CLI starts this process and speaks MCP (newline-delimited JSON-RPC)
// on stdin/stdout; every message is forwarded to the engine's loopback endpoint with the run's token, so the stdio
// and HTTP forms share one implementation, one token check and one gate.
// Environment: TEAMBOT_MCP_URL (http://127.0.0.1:<port>/mcp) and TEAMBOT_MCP_TOKEN (per-run token).
// node:http instead of fetch: a call can wait for the person's approval for hours (fetch gives up on headers after
// 300 s), and a loopback request must never go through an HTTP(S)_PROXY from the environment.
import { request } from "node:http";
import { createInterface } from "node:readline";

const url = process.env.TEAMBOT_MCP_URL;
const token = process.env.TEAMBOT_MCP_TOKEN;
if (!url || !token) {
  process.stderr.write("teambot-mcp-stdio: TEAMBOT_MCP_URL and TEAMBOT_MCP_TOKEN must be set\n");
  process.exit(2);
}
const target = new URL(url);
if (target.protocol !== "http:") {
  process.stderr.write("teambot-mcp-stdio: TEAMBOT_MCP_URL must be an http:// loopback URL\n");
  process.exit(2);
}

/** @type {string | undefined} */
let protocolVersion;
/** @type {Set<Promise<void>>} */
const inflight = new Set();

/** @param {unknown} message */
function write(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** @param {unknown[]} ids @param {string} message */
function fail(ids, message) {
  for (const id of ids) write({ jsonrpc: "2.0", id, error: { code: -32603, message } });
}

/** @param {string} text @param {string} type @returns {unknown[]} */
function parseBody(text, type) {
  if (type.includes("text/event-stream")) {
    return text
      .split(/\r?\n\r?\n/)
      .map((event) => event.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n"))
      .filter((data) => data.trim())
      .flatMap((data) => {
        const parsed = JSON.parse(data);
        return Array.isArray(parsed) ? parsed : [parsed];
      });
  }
  const parsed = JSON.parse(text);
  return Array.isArray(parsed) ? parsed : [parsed];
}

/** @param {string} body @returns {Promise<{ status: number; type: string; text: string }>} */
function post(body) {
  /** @type {Record<string, string | number>} */
  const headers = {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(body),
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
  };
  if (protocolVersion) headers["mcp-protocol-version"] = protocolVersion;
  return new Promise((resolve, reject) => {
    const req = request(target, { method: "POST", headers }, (res) => {
      /** @type {Buffer[]} */
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** @param {string} line */
async function forward(line) {
  /** @type {any} */
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  const ids = (Array.isArray(msg) ? msg : [msg]).filter((m) => m && m.method && m.id !== undefined && m.id !== null).map((m) => m.id);
  try {
    const res = await post(line);
    if (res.status < 200 || res.status >= 300) {
      fail(ids, `TeamBot MCP endpoint answered HTTP ${res.status}`);
      return;
    }
    if (!res.text.trim()) return;
    for (const out of parseBody(res.text, res.type)) {
      const version = /** @type {any} */ (out)?.result?.protocolVersion;
      if (typeof version === "string") protocolVersion = version;
      write(out);
    }
  } catch (err) {
    fail(ids, `TeamBot is not reachable: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const p = forward(line).finally(() => inflight.delete(p));
  inflight.add(p);
});
rl.on("close", () => {
  void Promise.allSettled([...inflight]).then(() => process.exit(0));
});
