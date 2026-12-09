import { defineConfig } from "vitest/config";

// Every driver test starts real child processes (the fake CLIs run on Node). On a busy machine or a slow CI runner one
// spawn can take seconds, so vitest's default 5 s per test is too tight. A real hang still fails, after 30 s.
export default defineConfig({
  test: {
    name: "@teambot/drivers",
    root: import.meta.dirname,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
