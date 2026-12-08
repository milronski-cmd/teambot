import { build } from "esbuild";
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Packaging step only (dev runs the .ts sources directly): Node does not strip types in files under node_modules,
 * which is where workspace packages end up inside app.asar, so the installed app runs three ESM bundles:
 * dist/main.mjs (Electron main), dist/engine-host.mjs (utilityProcess) and dist/server.mjs (the engine).
 * TEAMBOT_SERVER_ENTRY overrides the server entry (default: the @teambot/server package entry).
 */
const root = fileURLToPath(new URL("..", import.meta.url));
const serverEntry = process.env["TEAMBOT_SERVER_ENTRY"] ?? fileURLToPath(import.meta.resolve("@teambot/server"));

rmSync(new URL("../dist/", import.meta.url), { recursive: true, force: true });
await build({
  absWorkingDir: root,
  entryPoints: { main: "src/main.ts", "engine-host": "src/engine-host.ts", server: serverEntry },
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  external: ["electron"],
  banner: { js: "import { createRequire as __tbCreateRequire } from 'node:module'; const require = __tbCreateRequire(import.meta.url);" },
  sourcemap: "linked",
  legalComments: "linked",
  logLevel: "info",
});
