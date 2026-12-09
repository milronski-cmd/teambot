// Fake `cua-driver mcp`: line-delimited JSON-RPC 2.0 on stdio with a few desktop tools.
// FAKE_CUA_EXIT_ON=<tool> makes the process exit when that tool is called.
import { createInterface } from "node:readline";

const tools = [
  { name: "get_desktop_state", description: "Desktop state with a screenshot", inputSchema: { type: "object", properties: {} } },
  { name: "click", description: "Click", inputSchema: { type: "object", properties: { x: { type: "number" }, y: { type: "number" } } } },
  { name: "type_text", description: "Type", inputSchema: { type: "object", properties: { text: { type: "string" } } } },
  { name: "echo_env", description: "Test only: the value of an environment variable", inputSchema: { type: "object", properties: { name: { type: "string" } } } },
];

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
process.stdout.write("cua-driver fake starting (not json)\n");

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") return send({ id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-cua", version: "0" } } });
  if (msg.method === "tools/list") return send({ id: msg.id, result: { tools } });
  if (msg.method === "tools/call") {
    const { name, arguments: args } = msg.params;
    if (process.env.FAKE_CUA_EXIT_ON === name) process.exit(3);
    if (name === "get_desktop_state") return send({ id: msg.id, result: { content: [{ type: "image", data: Buffer.from("png-bytes").toString("base64"), mimeType: "image/png" }] } });
    if (name === "echo_env") return send({ id: msg.id, result: { content: [{ type: "text", text: process.env[args.name] ?? "(unset)" }] } });
    if (name === "click") return send({ id: msg.id, result: { content: [{ type: "text", text: `clicked ${args.x},${args.y}` }] } });
    return send({ id: msg.id, result: { content: [{ type: "text", text: `no tool ${name}` }], isError: true } });
  }
  send({ id: msg.id, error: { code: -32601, message: `unknown method ${msg.method}` } });
});
