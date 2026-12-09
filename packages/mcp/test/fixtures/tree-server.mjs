// Stdio MCP server that does not exit when stdin closes (some real servers keep running). Tests start it through a
// .cmd launcher, like npx behind cmd.exe, and read { pid, ppid } from the file in TREE_PID_FILE.
import { writeFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

writeFileSync(process.env.TREE_PID_FILE ?? "", JSON.stringify({ pid: process.pid, ppid: process.ppid }));
const server = new Server({ name: "tree", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: "noop", inputSchema: { type: "object" } }] }));
setInterval(() => {}, 60_000);
await server.connect(new StdioServerTransport());
