import { defineConfig } from "vitest/config";

// The tests start real child processes (the idle probe, a host daemon) and a real browser. Under the full suite's
// parallel load one start can take seconds, so vitest's default 5 s per test is too tight. A real hang still fails,
// after 30 s.
export default defineConfig({
  test: {
    name: "@teambot/computer",
    root: import.meta.dirname,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
