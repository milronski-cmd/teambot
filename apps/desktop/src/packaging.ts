import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

/**
 * What the installer must carry as extraResources (electron-builder.yml), relative to the repo root, and where it
 * lands in resources/. The engine gets resources/ as ENV.resourcesDir and resources/web as ENV.webDist.
 */
export const EXTRA_RESOURCES = [
  { from: "apps/web/dist", to: "web", mustContain: "index.html" },
  { from: "prompts", to: "prompts" },
  { from: "templates", to: "templates" },
  { from: "skills", to: "skills" },
] as const;

/**
 * Paths that are missing or empty. electron-builder only warns about a missing extraResources folder and builds an
 * installer without it, so packaging checks first and stops.
 */
export function missingResources(repoRoot: string): string[] {
  const missing: string[] = [];
  for (const r of EXTRA_RESOURCES) {
    const dir = join(repoRoot, r.from);
    let ok = false;
    try {
      ok = statSync(dir).isDirectory() && readdirSync(dir).length > 0;
      if (ok && "mustContain" in r) ok = existsSync(join(dir, r.mustContain));
    } catch {
      ok = false;
    }
    if (!ok) missing.push("mustContain" in r ? `${r.from}/${r.mustContain}` : r.from);
  }
  return missing;
}

/**
 * Third-party packages the engine bundle (dist/server.mjs) leaves external because they load native code or files
 * next to themselves. They ship as resources/node_modules with everything they depend on, found from `requiredBy`.
 */
export const ENGINE_EXTERNALS = [
  { name: "playwright-core", requiredBy: "packages/computer" },
  { name: "sqlite-vec", requiredBy: "packages/memory" },
  { name: "@huggingface/transformers", requiredBy: "packages/providers" },
] as const;

/** Dependencies never shipped: transformers.js' Node build already contains onnxruntime-web (140 MB as a package). */
export const ENGINE_OMIT: readonly string[] = ["onnxruntime-web"];

export interface EngineStub {
  name: string;
  /** Thrown when anything calls the stub. */
  message: string;
  /** Why it is not shipped (README, THIRD_PARTY_LICENSES.txt). */
  reason: string;
}

/**
 * Dependencies an external imports but TeamBot never calls: a stub module takes their place in resources/node_modules.
 * transformers.js imports sharp at load for image inputs; TeamBot only embeds text. sharp's prebuilt libvips for
 * Windows (20 MB) links LGPL-3.0 libraries whose licence texts and sources its npm package does not carry, so the
 * licence check (src/licenses.ts) refuses it.
 */
export const ENGINE_STUBS: readonly EngineStub[] = [
  {
    name: "sharp",
    message: "sharp is not part of TeamBot: local models take text, not images",
    reason: "transformers.js loads it for image inputs only; TeamBot embeds text, and sharp's prebuilt libvips carries LGPL-3.0 libraries",
  },
];

/** The stub package: a CommonJS function (truthy for `import x from`) that throws when called. */
export function writeStub(dir: string, stub: EngineStub): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: stub.name, version: "0.0.0-teambot-stub", private: true, main: "index.cjs", description: `Stands in for ${stub.name} in the packed TeamBot: ${stub.reason}` }, null, 2)}\n`);
  writeFileSync(
    join(dir, "index.cjs"),
    `"use strict";\nfunction stub() {\n  throw new Error(${JSON.stringify(stub.message)});\n}\nmodule.exports = stub;\nmodule.exports.default = stub;\n`,
  );
}

/** Engine sources whose import.meta is rewritten: apps/server and the workspace packages (repo-relative, "/"). */
export const isEngineSource = (repoRelPath: string): boolean => /^(apps\/server|packages\/[^/]+)\/src\/.+\.ts$/.test(repoRelPath);

/**
 * Defines the helpers relocateImportMeta() calls. The bundles run from resources/app.asar/dist/, so "../../" is
 * resources/, where stageEngineFiles() mirrors the repo files the engine reads relative to its own sources.
 */
export const ENGINE_BUNDLE_BANNER = [
  "import { createRequire as __tbCreateRequire } from 'node:module';",
  "import { fileURLToPath as __tbFileURLToPath } from 'node:url';",
  "import { dirname as __tbDirname } from 'node:path';",
  "const require = __tbCreateRequire(import.meta.url);",
  "const __tbRoot = new URL('../../', import.meta.url);",
  "const __tbModuleUrl = (rel) => new URL(rel, __tbRoot).href;",
  "const __tbModulePath = (rel) => __tbFileURLToPath(__tbModuleUrl(rel));",
  "const __tbModuleDir = (rel) => __tbDirname(__tbModulePath(rel));",
].join(" ");

/**
 * Workspace sources find their i18n files, prompts and the MCP stdio entry relative to import.meta.url; inside one
 * bundle that would be dist/server.mjs for all of them. Each use becomes the source's own repo path under resources/.
 */
export function relocateImportMeta(source: string, repoRelPath: string): string {
  const rel = JSON.stringify(repoRelPath);
  const out = source
    .replace(/\bimport\.meta\.url\b/g, `__tbModuleUrl(${rel})`)
    .replace(/\bimport\.meta\.dirname\b/g, `__tbModuleDir(${rel})`)
    .replace(/\bimport\.meta\.filename\b/g, `__tbModulePath(${rel})`);
  const left = /\bimport\.meta\b.{0,24}/.exec(out);
  if (left) throw new Error(`${repoRelPath}: the engine bundle cannot relocate "${left[0]}"`);
  return out;
}

/** The part of an esbuild metafile the packaging checks read. */
export interface BundleMeta {
  inputs: Record<string, { imports: readonly { path: string; external?: boolean }[] }>;
}

/**
 * Builtins that print a deprecation warning at every start when code outside node_modules loads them, which is what
 * a bundled dependency is. Inside node_modules Node stays silent, so only the bundle shows them.
 */
export const DEPRECATED_BUILTINS: readonly string[] = ["punycode"];

/** Bundle inputs that load a deprecated builtin, as "<input> -> <builtin>". */
export function deprecatedBuiltinImports(meta: BundleMeta): string[] {
  const out: string[] = [];
  for (const [input, { imports }] of Object.entries(meta.inputs)) {
    for (const imp of imports) {
      const name = imp.path.replace(/^node:/, "");
      if (imp.external && DEPRECATED_BUILTINS.includes(name)) out.push(`${input} -> ${name}`);
    }
  }
  return out;
}

interface PackageManifest {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

const readManifest = (dir: string): PackageManifest => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as PackageManifest;

/** Node's lookup from `fromDir` upwards (pnpm links included): the real directory of the first match. */
export function findInstalled(name: string, fromDir: string): string | undefined {
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, "node_modules", ...name.split("/"));
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export interface StagedPackage {
  name: string;
  version: string;
  /** Where it landed, relative to the staging folder ("node_modules/sharp"). */
  path: string;
}

export interface StageEngineInput {
  repoRoot: string;
  /** Becomes resources/ of the installed app; emptied first. */
  outDir: string;
  externals?: readonly { name: string; requiredBy: string }[];
  omit?: readonly string[];
  /** Written as a stub module instead of copied (with nothing they depend on). */
  stubs?: readonly EngineStub[];
  /** Platform of the packed app: native binaries for other platforms are left out. */
  target?: { platform: string; arch: string };
}

const SKIP_DIRS = new Set(["node_modules", "test", "dist"]);
const isWorkspaceFile = (name: string) => !name.endsWith(".ts") && !name.endsWith(".md") && !/^tsconfig.*\.json$/.test(name);

function copyWorkspaceFiles(from: string, to: string): number {
  let n = 0;
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) n += copyWorkspaceFiles(join(from, entry.name), join(to, entry.name));
    } else if (entry.isFile() && isWorkspaceFile(entry.name)) {
      mkdirSync(to, { recursive: true });
      cpSync(join(from, entry.name), join(to, entry.name));
      n++;
    }
  }
  return n;
}

/** Native builds per platform/arch that the target never loads. */
const PRUNE: Record<string, (dir: string, target: { platform: string; arch: string }) => void> = {
  "onnxruntime-node": (dir, target) => {
    const bin = join(dir, "bin", "napi-v6");
    if (!existsSync(bin)) return;
    for (const platform of readdirSync(bin)) {
      if (platform !== target.platform) {
        rmSync(join(bin, platform), { recursive: true, force: true });
        continue;
      }
      for (const arch of readdirSync(join(bin, platform))) if (arch !== target.arch) rmSync(join(bin, platform, arch), { recursive: true, force: true });
    }
  },
};

/**
 * Lays out what the engine bundle needs at run time next to app.asar: the non-TypeScript files of apps/server and
 * every packages/* (i18n, bin, package.json) at their repo paths, and the external packages with their dependencies
 * as one node_modules tree (hoisted where versions agree, nested where they differ), checked by Node's lookup rules.
 */
export function stageEngineFiles(input: StageEngineInput): { files: number; packages: StagedPackage[]; stubs: string[] } {
  const target = input.target ?? { platform: process.platform, arch: process.arch };
  const omit = new Set(input.omit ?? []);
  const stubs = new Map((input.stubs ?? []).map((s) => [s.name, s]));
  const stubbed = new Set<string>();
  rmSync(input.outDir, { recursive: true, force: true });
  mkdirSync(input.outDir, { recursive: true });

  let files = copyWorkspaceFiles(join(input.repoRoot, "apps", "server"), join(input.outDir, "apps", "server"));
  for (const pkg of readdirSync(join(input.repoRoot, "packages"), { withFileTypes: true })) {
    if (pkg.isDirectory()) files += copyWorkspaceFiles(join(input.repoRoot, "packages", pkg.name), join(input.outDir, "packages", pkg.name));
  }

  /** Staged directory → version and the real source directory it came from. */
  const staged = new Map<string, { name: string; version: string; src: string }>();
  const lookup = (name: string, fromDest: string): string | undefined => {
    let dir = fromDest;
    for (;;) {
      const candidate = join(dir, "node_modules", ...name.split("/"));
      if (staged.has(candidate)) return candidate;
      if (dir === input.outDir) return undefined;
      dir = dirname(dir);
    }
  };
  const queue: { name: string; fromSrc: string; fromDest: string; optional: boolean }[] = (input.externals ?? []).map((e) => ({
    name: e.name,
    fromSrc: join(input.repoRoot, ...e.requiredBy.split("/")),
    fromDest: input.outDir,
    optional: false,
  }));
  while (queue.length > 0) {
    const next = queue.shift()!;
    if (omit.has(next.name)) continue;
    const stub = stubs.get(next.name);
    if (stub) {
      if (!stubbed.has(next.name)) writeStub(join(input.outDir, "node_modules", ...next.name.split("/")), stub);
      stubbed.add(next.name);
      continue;
    }
    const src = findInstalled(next.name, next.fromSrc);
    if (!src) {
      if (next.optional) continue;
      throw new Error(`${next.name} is not installed (needed from ${next.fromSrc})`);
    }
    const manifest = readManifest(src);
    const found = lookup(next.name, next.fromDest);
    if (found && staged.get(found)?.version === manifest.version) continue;
    const dest = found ? join(next.fromDest, "node_modules", ...next.name.split("/")) : join(input.outDir, "node_modules", ...next.name.split("/"));
    const ownModules = join(src, "node_modules");
    cpSync(src, dest, { recursive: true, dereference: true, filter: (p) => p !== ownModules && !p.startsWith(ownModules + sep) });
    PRUNE[next.name]?.(dest, target);
    staged.set(dest, { name: next.name, version: manifest.version, src });
    for (const [deps, optional] of [[manifest.dependencies, false], [manifest.optionalDependencies, true]] as const) {
      for (const dep of Object.keys(deps ?? {})) queue.push({ name: dep, fromSrc: src, fromDest: dest, optional: optional || !!manifest.optionalDependencies?.[dep] });
    }
  }

  for (const [dest, pkg] of staged) {
    const manifest = readManifest(pkg.src);
    for (const dep of [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.optionalDependencies ?? {})]) {
      if (omit.has(dep) || stubbed.has(dep)) continue;
      const want = findInstalled(dep, pkg.src);
      if (!want) continue;
      const got = lookup(dep, dest);
      if (!got || staged.get(got)?.version !== readManifest(want).version) throw new Error(`staged ${pkg.name} would not find ${dep}@${readManifest(want).version}`);
    }
  }

  const packages = [...staged].map(([dest, p]) => ({ name: p.name, version: p.version, path: relative(input.outDir, dest).split(sep).join("/") }));
  return { files, packages, stubs: [...stubbed].sort() };
}
