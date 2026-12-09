import { createRequire } from "node:module";
import { relative, resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { DEFAULT_ENGINE_PORT } from "@teambot/contracts";

/** The npm package folder a module belongs to, relative to this app ("../../node_modules/.pnpm/x@1/node_modules/x"). */
function packageFolder(id: string): string | undefined {
  const path = id.split("?")[0]!.replace(/\\/g, "/");
  const at = path.lastIndexOf("node_modules/");
  if (id.startsWith("\0") || at < 0) return undefined;
  const rest = path.slice(at + "node_modules/".length).split("/");
  const name = rest[0]!.startsWith("@") ? rest.slice(0, 2) : rest.slice(0, 1);
  return relative(import.meta.dirname, resolve(path.slice(0, at + "node_modules/".length) + name.join("/"))).replace(/\\/g, "/");
}

/**
 * Writes dist/bundled-packages.json: the npm package folders with code in the build (JavaScript with rendered
 * output, and stylesheets), for the installer's THIRD_PARTY_LICENSES (apps/desktop/src/licenses.ts).
 * electron-builder leaves the file out of the app.
 */
function bundledPackages(): Plugin {
  return {
    name: "teambot-bundled-packages",
    apply: "build",
    generateBundle(_options, bundle) {
      const roots = new Set<string>();
      for (const out of Object.values(bundle)) {
        if (out.type !== "chunk") continue;
        for (const [id, mod] of Object.entries(out.modules)) {
          if (mod.renderedLength === 0 && !/\.css($|\?)/.test(id)) continue;
          const folder = packageFolder(id);
          if (folder) roots.add(folder);
        }
      }
      // Tailwind's compiler inlines its own stylesheets (preflight, theme) into ours; they are never modules.
      const tailwind = packageFolder(createRequire(import.meta.url).resolve("tailwindcss"));
      if (tailwind) roots.add(tailwind);
      this.emitFile({ type: "asset", fileName: "bundled-packages.json", source: `${JSON.stringify([...roots].sort(), null, 1)}\n` });
    },
  };
}

export default defineConfig(({ mode }) => ({
  plugins: [react(), tailwindcss(), bundledPackages()],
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
