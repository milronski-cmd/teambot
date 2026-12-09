import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  test: {
    name: "web",
    root: import.meta.dirname,
    environment: "jsdom",
    include: ["test/**/*.test.{ts,tsx}"],
    setupFiles: ["./test/setup.ts"],
    css: false,
    // The screen tests type and click through jsdom; alone they take one or two seconds, but under the full suite's
    // parallel load a typing test can pass vitest's default 5 s. A real hang still fails, after 15 s.
    testTimeout: 15_000,
  },
});
