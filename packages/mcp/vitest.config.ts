import { defineConfig } from "vitest/config";

// The stdio tests start real MCP servers (child processes on Node) and restart them. Under the full suite's parallel
// load one spawn can take seconds, so vitest's default 5 s per test is too tight. A real hang still fails, after 30 s.
export default defineConfig({
  test: {
    name: "@teambot/mcp",
    root: import.meta.dirname,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
