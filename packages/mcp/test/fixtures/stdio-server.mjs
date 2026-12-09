// Minimal stdio MCP server for tests: echo, env (what arrived in the environment and argv), crash (exits the process).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } },
    { name: "env", description: "Env check", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
    { name: "crash", description: "Exit", inputSchema: { type: "object" } },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  if (name === "echo") return { content: [{ type: "text", text: String(req.params.arguments?.text ?? "") }] };
  if (name === "env") {
    const report = {
      token: process.env.FIXTURE_TOKEN ?? null,
      mode: process.env.FIXTURE_MODE ?? null,
      leak: process.env.TEAMBOT_TEST_ENGINE_SECRET ?? null,
      expanded: process.env.FIXTURE_EXPANDED ?? null,
      hasPath: Boolean(process.env.PATH ?? process.env.Path),
      argv: process.argv.slice(2),
    };
    return { content: [{ type: "text", text: JSON.stringify(report) }] };
  }
  if (name === "crash") {
    setTimeout(() => process.exit(1), 5);
    return { content: [{ type: "text", text: "bye" }] };
  }
  return { content: [{ type: "text", text: "unknown" }], isError: true };
});
process.stderr.write(`fixture started with token ${process.env.FIXTURE_TOKEN ?? "none"}\n`);
await server.connect(new StdioServerTransport());
