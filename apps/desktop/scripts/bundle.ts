import { build, type Plugin } from "esbuild";
import { readFile } from "node:fs/promises";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { bundledRoots, thirdPartyLicenses, webBundledRoots } from "../src/licenses.ts";
import { deprecatedBuiltinImports, ENGINE_BUNDLE_BANNER, ENGINE_EXTERNALS, ENGINE_OMIT, ENGINE_STUBS, isEngineSource, relocateImportMeta, stageEngineFiles } from "../src/packaging.ts";

/**
 * Packaging step only (dev runs the .ts sources directly): Node does not strip types in files under node_modules,
 * which is where workspace packages end up inside app.asar, so the installed app runs three ESM bundles:
 * dist/main.mjs (Electron main), dist/engine-host.mjs (utilityProcess) and dist/server.mjs (the engine with its
 * platform packages). dist/engine/ becomes resources/ next to app.asar: the files the engine reads relative to its
 * sources, and the packages it keeps external (native code) as node_modules.
 * dist/licenses/THIRD_PARTY_LICENSES.txt lists every npm package the app carries (the three bundles,
 * resources/node_modules and the dashboard in resources/web, so the dashboard must be built first) with its licence;
 * the step stops when a package's licence is unknown or one we cannot ship (src/licenses.ts).
 * TEAMBOT_SERVER_ENTRY overrides the server entry (default: scripts/engine-entry.ts).
 */
const root = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = join(root, "..", "..");
const serverEntry = process.env["TEAMBOT_SERVER_ENTRY"] ?? join(root, "scripts", "engine-entry.ts");

const relocate: Plugin = {
  name: "teambot-relocate-import-meta",
  setup(b) {
    b.onLoad({ filter: /\.ts$/ }, async (args) => {
      const rel = relative(repoRoot, args.path).split(sep).join("/");
      if (!isEngineSource(rel)) return undefined;
      const text = await readFile(args.path, "utf8");
      if (!text.includes("import.meta")) return undefined;
      return { contents: relocateImportMeta(text, rel), loader: "ts" };
    });
  },
};

rmSync(new URL("../dist/", import.meta.url), { recursive: true, force: true });
const result = await build({
  absWorkingDir: root,
  entryPoints: { main: "src/main.ts", "engine-host": "src/engine-host.ts", server: serverEntry },
  outdir: "dist",
  outExtension: { ".js": ".mjs" },
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  external: ["electron", ...ENGINE_EXTERNALS.map((e) => e.name)],
  plugins: [relocate],
  banner: { js: ENGINE_BUNDLE_BANNER },
  sourcemap: "linked",
  legalComments: "linked",
  logLevel: "info",
  metafile: true,
});

const deprecated = deprecatedBuiltinImports(result.metafile);
if (deprecated.length > 0) throw new Error(`bundled code loads a deprecated Node builtin (a warning at every start):\n${deprecated.join("\n")}`);

const engineDir = join(root, "dist", "engine");
const staged = stageEngineFiles({ repoRoot, outDir: engineDir, externals: ENGINE_EXTERNALS, omit: ENGINE_OMIT, stubs: ENGINE_STUBS });
console.log(`engine files: ${staged.files} workspace files, ${staged.packages.length} packages in node_modules, stubs for ${staged.stubs.join(", ") || "none"}`);

const licenses = thirdPartyLicenses({
  repoRoot,
  product: "TeamBot",
  version: (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version,
  stubs: ENGINE_STUBS.filter((s) => staged.stubs.includes(s.name)),
  roots: [
    ...bundledRoots(result.metafile, root).map((dir) => ({ dir, shippedIn: "app" as const })),
    ...staged.packages.map((p) => ({ dir: join(engineDir, ...p.path.split("/")), shippedIn: "engine-modules" as const })),
    ...webBundledRoots(join(repoRoot, "apps", "web")).map((dir) => ({ dir, shippedIn: "dashboard" as const })),
  ],
});
mkdirSync(join(root, "dist", "licenses"), { recursive: true });
writeFileSync(join(root, "dist", "licenses", "THIRD_PARTY_LICENSES.txt"), licenses.text);
console.log(`third-party licences: ${licenses.packages.length} packages in dist/licenses/THIRD_PARTY_LICENSES.txt`);
