import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { DEFAULT_ENGINE_PORT } from "@teambot/contracts";

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss()],
  define: mode === "mock" ? { "import.meta.env.VITE_MOCK": JSON.stringify("1") } : {},
  server: {
    port: 5173,
    // The engine on loopback; GET /api/v1/session then sets the session cookie for this origin.
    proxy: { "/api": { target: process.env.TEAMBOT_API ?? `http://127.0.0.1:${DEFAULT_ENGINE_PORT}`, changeOrigin: false } },
  },
  build: {
    outDir: "dist",
    sourcemap: true,
    rolldownOptions: {
      output: {
        // Long-lived vendor chunks next to the app code: each stays under the 500 kB warning and survives app updates
        // in the browser cache. Screens, the markdown renderer and the command bar are lazy chunks of their own.
        codeSplitting: {
          groups: [
            { name: "react", test: /node_modules[\\/](?:\.pnpm[\\/])?(?:react|react-dom|scheduler)[@\\/]/ },
            { name: "tanstack", test: /node_modules[\\/].*@tanstack/ },
            { name: "schema", test: /node_modules[\\/].*zod|packages[\\/]contracts/ },
          ],
        },
      },
    },
  },
}));
