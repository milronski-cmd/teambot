import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { deprecatedBuiltinImports, ENGINE_BUNDLE_BANNER, ENGINE_EXTERNALS, ENGINE_STUBS, isEngineSource, relocateImportMeta, stageEngineFiles } from "../src/packaging.ts";
import { tempDirs } from "./temp-dirs.ts";

const resourcesDir = tempDirs("tb-desktop-banner-");
const repoDir = tempDirs("tb-desktop-stage-");

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const pkg = (dir: string, name: string, version: string, extra: Record<string, unknown> = {}) =>
  write(join(dir, "package.json"), JSON.stringify({ name, version, ...extra }));
/** pnpm links packages with junctions on Windows; they need no extra rights. */
const link = (target: string, path: string) => {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, "junction");
};

describe("engine bundle: import.meta of workspace sources", () => {
  it("rewrites url, dirname and filename to the source's repo path and refuses anything else", () => {
    const out = relocateImportMeta(
      `const a = new URL("../i18n/nl.json", import.meta.url);\nconst b = import.meta.dirname;\nconst c = import.meta.filename;`,
      "packages/knowledge/src/i18n.ts",
    );
    expect(out).toBe(
      `const a = new URL("../i18n/nl.json", __tbModuleUrl("packages/knowledge/src/i18n.ts"));\nconst b = __tbModuleDir("packages/knowledge/src/i18n.ts");\nconst c = __tbModulePath("packages/knowledge/src/i18n.ts");`,
    );
    expect(() => relocateImportMeta("const r = import.meta.resolve('x');", "packages/x/src/a.ts")).toThrow(/cannot relocate "import\.meta\.resolve/);
    expect(isEngineSource("packages/memory/src/vectors.ts")).toBe(true);
    expect(isEngineSource("apps/server/src/wiring/packages.ts")).toBe(true);
    expect(isEngineSource("apps/desktop/src/main.ts")).toBe(false);
    expect(isEngineSource("packages/memory/test/a.test.ts")).toBe(false);
  });

  it("a bundle in resources/app.asar/dist resolves those paths under resources/", async () => {
    const resources = resourcesDir();
    const bundle = join(resources, "app.asar", "dist", "server.mjs");
    const code = relocateImportMeta(
      `export const i18n = new URL("../i18n/nl.json", import.meta.url).href;\nexport const dir = import.meta.dirname;\nexport const prompts = new URL("../../../prompts/memory/", import.meta.url).href;`,
      "packages/knowledge/src/i18n.ts",
    );
    write(bundle, `${ENGINE_BUNDLE_BANNER}\n${code}\nexport const req = typeof require;`);
    const mod = (await import(pathToFileURL(bundle).href)) as { i18n: string; dir: string; prompts: string; req: string };
    expect(mod.i18n).toBe(pathToFileURL(join(resources, "packages", "knowledge", "i18n", "nl.json")).href);
    expect(mod.dir).toBe(join(resources, "packages", "knowledge", "src"));
    expect(mod.prompts).toBe(`${pathToFileURL(join(resources, "prompts", "memory")).href}/`);
    expect(mod.req).toBe("function");
  });
});

describe("engine bundle: staged files", () => {
  it("copies the workspace's run-time files and the externals' dependencies the way Node will look them up", () => {
    const repo = repoDir();
    const store = join(repo, "node_modules", ".pnpm");
    pkg(join(repo, "apps", "server"), "@teambot/server", "5.0.0");
    write(join(repo, "apps", "server", "i18n", "nl.json"), "{}");
    write(join(repo, "apps", "server", "src", "engine.ts"), "export {};");
    write(join(repo, "apps", "server", "test", "fixture.json"), "{}");
    write(join(repo, "apps", "server", "README.md"), "#");
    pkg(join(repo, "packages", "mcp"), "@teambot/mcp", "5.0.0");
    write(join(repo, "packages", "mcp", "bin", "stdio.mjs"), "// entry");
    write(join(repo, "packages", "mcp", "tsconfig.json"), "{}");
    pkg(join(repo, "packages", "memory"), "@teambot/memory", "5.0.0");

    const real = (id: string, name: string) => join(store, id, "node_modules", ...name.split("/"));
    pkg(real("a@1.0.0", "a"), "a", "1.0.0", { dependencies: { b: "^1", d: "^1", "@x/omit-me": "^1" }, optionalDependencies: { "not-installed": "^1" } });
    write(join(real("a@1.0.0", "a"), "node_modules", ".bin", "tool"), "pnpm bin link");
    write(join(real("a@1.0.0", "a"), "index.js"), "module.exports = 1;");
    pkg(real("b@1.0.0", "b"), "b", "1.0.0", { dependencies: { d: "^2" } });
    pkg(real("d@1.0.0", "d"), "d", "1.0.0");
    pkg(real("d@2.0.0", "d"), "d", "2.0.0");
    pkg(real("onnxruntime-node@1.0.0", "onnxruntime-node"), "onnxruntime-node", "1.0.0");
    for (const p of ["win32/x64", "win32/arm64", "linux/x64"]) write(join(real("onnxruntime-node@1.0.0", "onnxruntime-node"), "bin", "napi-v6", ...p.split("/"), "binding.node"), "x");
    link(real("b@1.0.0", "b"), join(store, "a@1.0.0", "node_modules", "b"));
    link(real("d@1.0.0", "d"), join(store, "a@1.0.0", "node_modules", "d"));
    link(real("d@2.0.0", "d"), join(store, "b@1.0.0", "node_modules", "d"));
    link(real("a@1.0.0", "a"), join(repo, "packages", "memory", "node_modules", "a"));
    link(real("onnxruntime-node@1.0.0", "onnxruntime-node"), join(repo, "packages", "memory", "node_modules", "onnxruntime-node"));

    const out = join(repo, "out");
    const staged = stageEngineFiles({
      repoRoot: repo,
      outDir: out,
      externals: [{ name: "a", requiredBy: "packages/memory" }, { name: "onnxruntime-node", requiredBy: "packages/memory" }],
      omit: ["@x/omit-me"],
      target: { platform: "win32", arch: "x64" },
    });

    expect(staged.files).toBe(5);
    for (const f of ["apps/server/package.json", "apps/server/i18n/nl.json", "packages/mcp/bin/stdio.mjs", "packages/mcp/package.json", "packages/memory/package.json"]) expect(existsSync(join(out, f))).toBe(true);
    for (const f of ["apps/server/src/engine.ts", "apps/server/test/fixture.json", "apps/server/README.md", "packages/mcp/tsconfig.json"]) expect(existsSync(join(out, f))).toBe(false);

    expect(staged.packages.map((p) => `${p.path}@${p.version}`).sort()).toEqual([
      "node_modules/a@1.0.0",
      "node_modules/b/node_modules/d@2.0.0",
      "node_modules/b@1.0.0",
      "node_modules/d@1.0.0",
      "node_modules/onnxruntime-node@1.0.0",
    ]);
    expect(readFileSync(join(out, "node_modules", "a", "index.js"), "utf8")).toBe("module.exports = 1;");
    expect(existsSync(join(out, "node_modules", "a", "node_modules"))).toBe(false);
    const bin = join(out, "node_modules", "onnxruntime-node", "bin", "napi-v6");
    expect(existsSync(join(bin, "win32", "x64", "binding.node"))).toBe(true);
    expect(existsSync(join(bin, "win32", "arm64"))).toBe(false);
    expect(existsSync(join(bin, "linux"))).toBe(false);
  });

  it("writes a stub for a dependency the app never calls, and ships nothing it depends on", () => {
    const repo = repoDir();
    const store = join(repo, "node_modules", ".pnpm");
    const real = (id: string, name: string) => join(store, id, "node_modules", ...name.split("/"));
    mkdirSync(join(repo, "apps", "server"), { recursive: true });
    pkg(join(repo, "packages", "providers"), "@teambot/providers", "5.0.0");
    pkg(real("tf@1.0.0", "tf"), "tf", "1.0.0", { dependencies: { sharp: "^1" } });
    pkg(real("sharp@1.0.0", "sharp"), "sharp", "1.0.0", { dependencies: { "native-lgpl": "^1" } });
    pkg(real("native-lgpl@1.0.0", "native-lgpl"), "native-lgpl", "1.0.0");
    link(real("sharp@1.0.0", "sharp"), join(store, "tf@1.0.0", "node_modules", "sharp"));
    link(real("native-lgpl@1.0.0", "native-lgpl"), join(store, "sharp@1.0.0", "node_modules", "native-lgpl"));
    link(real("tf@1.0.0", "tf"), join(repo, "packages", "providers", "node_modules", "tf"));

    const out = join(repo, "out");
    const staged = stageEngineFiles({ repoRoot: repo, outDir: out, externals: [{ name: "tf", requiredBy: "packages/providers" }], stubs: ENGINE_STUBS });
    expect(staged.packages.map((p) => p.path)).toEqual(["node_modules/tf"]);
    expect(staged.stubs).toEqual(["sharp"]);
    expect(existsSync(join(out, "node_modules", "native-lgpl"))).toBe(false);
    const sharp = createRequire(join(out, "node_modules", "tf", "package.json"))("sharp") as () => unknown;
    expect(typeof sharp).toBe("function");
    expect(() => sharp()).toThrow(/sharp is not part of TeamBot/);
  });

  it("stops when an external package is not installed", () => {
    const repo = repoDir();
    mkdirSync(join(repo, "apps", "server"), { recursive: true });
    mkdirSync(join(repo, "packages", "memory"), { recursive: true });
    expect(() => stageEngineFiles({ repoRoot: repo, outDir: join(repo, "out"), externals: [{ name: "sqlite-vec", requiredBy: "packages/memory" }] })).toThrow(/sqlite-vec is not installed/);
  });

  it("the repo's externals are installed where the packages that use them can find them", () => {
    const repo = join(import.meta.dirname, "..", "..", "..");
    for (const e of ENGINE_EXTERNALS) {
      const deps = (JSON.parse(readFileSync(join(repo, e.requiredBy, "package.json"), "utf8")) as { dependencies?: Record<string, string> }).dependencies ?? {};
      expect(Object.keys(deps)).toContain(e.name);
    }
  });
});

describe("engine bundle: deprecated builtins", () => {
  it("names each bundled input that loads one", () => {
    const meta = {
      inputs: {
        "node_modules/tr46/index.js": { imports: [{ path: "punycode", external: true }] },
        "node_modules/tr46-new/index.js": { imports: [{ path: "node_modules/punycode/punycode.js" }] },
        "node_modules/x/index.js": { imports: [{ path: "node:punycode", external: true }, { path: "node:url", external: true }] },
      },
    };
    expect(deprecatedBuiltinImports(meta)).toEqual(["node_modules/tr46/index.js -> punycode", "node_modules/x/index.js -> punycode"]);
  });

  it("the Telegram channel's grammY bundles without Node's punycode (DEP0040)", async () => {
    const gateway = join(import.meta.dirname, "..", "..", "..", "packages", "gateway");
    const result = await build({
      stdin: { contents: 'export { Api } from "grammy";', resolveDir: gateway, loader: "js" },
      bundle: true,
      platform: "node",
      format: "esm",
      write: false,
      metafile: true,
      logLevel: "silent",
    });
    expect(Object.keys(result.metafile.inputs).some((p) => p.includes("node-fetch"))).toBe(true);
    expect(deprecatedBuiltinImports(result.metafile)).toEqual([]);
  });
});
