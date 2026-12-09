import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * THIRD_PARTY_LICENSES.txt of the installed app (scripts/bundle.ts writes it, electron-builder ships it as
 * resources/licenses/THIRD_PARTY_LICENSES.txt): every npm package whose code the app carries, with its licence text.
 */
export type ShippedIn = "app" | "engine-modules" | "dashboard";

export const SHIPPED_IN_TEXT: Record<ShippedIn, string> = {
  app: "bundled into the app's JavaScript (resources/app.asar/dist/*.mjs)",
  "engine-modules": "shipped as files in resources/node_modules",
  dashboard: "bundled into the dashboard (resources/web)",
};

/**
 * Licences we ship without conditions beyond keeping the notice. MPL-2.0 is file-level copyleft: fine for
 * unmodified files whose source stays available, which the package's repository (listed with it) provides.
 * CC-BY-4.0 and Python-2.0 are attribution licences (data tables, ports of Python code).
 */
export const ALLOWED_LICENSES: ReadonlySet<string> = new Set([
  "0BSD",
  "Apache-2.0",
  "BlueOak-1.0.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "CC-BY-4.0",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT-0",
  "MPL-2.0",
  "Python-2.0",
  "Unlicense",
  "Zlib",
]);

/** Licences that would put conditions on TeamBot itself (strong or library copyleft, non-commercial, source-available). */
const REFUSED = /^(A?GPL|LGPL|EUPL|SSPL|OSL|CPAL|RPL|CC-BY-NC|CC-BY-SA|CC-BY-ND|BUSL|FSL|Elastic|Commons-Clause|UNLICENSED)/i;

export interface LicenseFile {
  name: string;
  text: string;
}

export interface PackageInfo {
  name: string;
  version: string;
  dir: string;
  /** package.json "license" (or the legacy "licenses" list as an OR expression). */
  license?: string;
  repository?: string;
  homepage?: string;
  author?: string;
  /** LICENSE, LICENCE, COPYING, NOTICE, UNLICENSE and third-party notice files in the package root (NOTICE matters for Apache-2.0). */
  files: LicenseFile[];
}

export interface ShippedPackage extends PackageInfo {
  shippedIn: ShippedIn[];
  /** The licence we use it under: the expression, or the allowed branch of an OR. */
  usedUnder: string;
}

const LICENSE_FILE = /^(licen[cs]e|copying|notice|unlicense|third[-_ ]?party[-_ ]?notices)([-._].*)?$/i;

/**
 * What a package's own files leave out, by package name: printed with it. onnxruntime-node's npm package carries
 * neither its licence file nor the notices of the libraries inside its native onnxruntime library.
 */
export const PACKAGE_NOTES: Readonly<Record<string, (version: string) => string>> = {
  "onnxruntime-node": (v) =>
    `its native onnxruntime library contains third-party components, which Microsoft lists with their licences in https://github.com/microsoft/onnxruntime/blob/v${v}/ThirdPartyNotices.txt`,
};

/**
 * Root folder of the npm package a bundled file belongs to: the folder after the last node_modules (two for a
 * scope). Our own sources and virtual modules ("<define:x>", "\0commonjs…") have none. Relative paths resolve
 * against `baseDir` (esbuild metafile paths are relative to absWorkingDir).
 */
export function packageRootOf(file: string, baseDir: string): string | undefined {
  if (file.startsWith("\0") || file.startsWith("<")) return undefined;
  const path = file.split("?")[0]!.replace(/\\/g, "/");
  const at = path.lastIndexOf("node_modules/");
  if (at < 0) return undefined;
  const rest = path.slice(at + "node_modules/".length).split("/");
  const name = rest[0]?.startsWith("@") ? rest.slice(0, 2) : rest.slice(0, 1);
  if (name.length === 0 || name.some((s) => !s)) return undefined;
  return resolve(baseDir, path.slice(0, at + "node_modules/".length) + name.join("/"));
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);

function urlOf(v: unknown): string | undefined {
  const raw = typeof v === "object" && v !== null ? (v as { url?: unknown }).url : v;
  const s = text(raw);
  if (!s) return undefined;
  if (/^[\w.-]+\/[\w.-]+$/.test(s)) return `https://github.com/${s}`;
  return s.replace(/^git\+/, "").replace(/^github:/, "https://github.com/").replace(/\.git$/, "");
}

function licenseOf(manifest: Record<string, unknown>): string | undefined {
  const l = manifest["license"];
  if (typeof l === "string") return text(l);
  if (typeof l === "object" && l !== null) return text((l as { type?: unknown }).type);
  const list = manifest["licenses"];
  if (Array.isArray(list)) {
    const types = list.map((x) => (typeof x === "string" ? x : text((x as { type?: unknown } | null)?.type))).filter((x): x is string => !!x);
    if (types.length > 0) return types.length === 1 ? types[0] : `(${types.join(" OR ")})`;
  }
  return undefined;
}

export function readPackageInfo(dir: string): PackageInfo {
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as Record<string, unknown>;
  const files: LicenseFile[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!LICENSE_FILE.test(name)) continue;
    const path = join(dir, name);
    if (!statSync(path).isFile()) continue;
    files.push({ name, text: readFileSync(path, "utf8").replace(/\r\n/g, "\n").trim() });
  }
  const author = manifest["author"];
  const info: PackageInfo = { name: String(manifest["name"]), version: String(manifest["version"]), dir, files };
  const license = licenseOf(manifest);
  if (license) info.license = license;
  const repository = urlOf(manifest["repository"]);
  if (repository) info.repository = repository;
  const homepage = text(manifest["homepage"]);
  if (homepage && homepage !== repository) info.homepage = homepage;
  const authorText = typeof author === "object" && author !== null ? text((author as { name?: unknown }).name) : text(author);
  if (authorText) info.author = authorText;
  return info;
}

/** Recognises the common licence texts, for packages whose package.json names none. */
export function licenseFromText(t: string): string | undefined {
  const s = t.replace(/\s+/g, " ");
  if (/Apache License,? Version 2\.0/i.test(s)) return "Apache-2.0";
  if (/Permission is hereby granted, free of charge, to any person obtaining a copy/i.test(s)) {
    return /The above copyright notice and this permission notice shall be included/i.test(s) ? "MIT" : "MIT-0";
  }
  if (/Permission to use, copy, modify, and\/or distribute this software for any purpose with or without fee/i.test(s)) return "ISC";
  if (/Redistribution and use in source and binary forms/i.test(s)) return /Neither the name/i.test(s) ? "BSD-3-Clause" : "BSD-2-Clause";
  if (/This is free and unencumbered software released into the public domain/i.test(s)) return "Unlicense";
  return undefined;
}

type Verdict = { ok: true; usedUnder: string } | { ok: false; problem: string };

function judgeId(id: string): Verdict {
  const base = id.replace(/\+$/, "").replace(/-or-later$|-only$/, "");
  if (ALLOWED_LICENSES.has(base)) return { ok: true, usedUnder: base };
  if (REFUSED.test(base)) return { ok: false, problem: `${id} is a licence we cannot ship` };
  return { ok: false, problem: `${id} is not a licence on the allowed list` };
}

/**
 * SPDX expression → the licence we use the package under. OR takes the first allowed branch (so the result never
 * holds an OR), AND needs every part, "X WITH exception" is judged as X (exceptions only add permissions).
 * "SEE LICENSE IN" and unknown ids fail.
 */
export function judgeLicense(expression: string | undefined, files: readonly LicenseFile[] = []): Verdict {
  if (!expression) {
    const found = files.map((f) => licenseFromText(f.text)).find((x) => x !== undefined);
    return found ? judgeId(found) : { ok: false, problem: "no licence in package.json and no recognisable licence file" };
  }
  if (/^SEE LICEN[CS]E IN /i.test(expression)) return { ok: false, problem: `custom licence (${expression})` };
  const tokens = expression.match(/\(|\)|[^\s()]+/g) ?? [];
  let i = 0;
  const parseOr = (): Verdict => {
    let left = parseAnd();
    while (tokens[i]?.toUpperCase() === "OR") {
      i++;
      const right = parseAnd();
      left = left.ok ? left : right.ok ? right : { ok: false, problem: `${left.problem}; ${right.problem}` };
    }
    return left;
  };
  const parseAnd = (): Verdict => {
    let left = parseWith();
    while (tokens[i]?.toUpperCase() === "AND") {
      i++;
      const right = parseWith();
      left = !left.ok ? left : !right.ok ? right : { ok: true, usedUnder: `${left.usedUnder} AND ${right.usedUnder}` };
    }
    return left;
  };
  const parseWith = (): Verdict => {
    const v = parseAtom();
    if (tokens[i]?.toUpperCase() === "WITH") i += 2;
    return v;
  };
  const parseAtom = (): Verdict => {
    const tok = tokens[i++];
    if (tok === undefined) return { ok: false, problem: `incomplete licence expression "${expression}"` };
    if (tok === "(") {
      const v = parseOr();
      if (tokens[i++] !== ")") return { ok: false, problem: `unbalanced licence expression "${expression}"` };
      return v;
    }
    return judgeId(tok);
  };
  const v = parseOr();
  return i < tokens.length ? { ok: false, problem: `unreadable licence expression "${expression}"` } : v;
}

export interface CollectResult {
  packages: ShippedPackage[];
  /** "name@version: why"; the pack stops when this is not empty. */
  problems: string[];
}

/**
 * The shipped packages from package roots, one entry per name@version (pnpm can hold the same version twice, for
 * different peers). Our own workspace packages (@teambot/*) are left out: TeamBot's licence covers them.
 */
export function collectPackages(roots: readonly { dir: string; shippedIn: ShippedIn }[]): CollectResult {
  const byId = new Map<string, ShippedPackage>();
  const problems: string[] = [];
  for (const root of roots) {
    const info = readPackageInfo(root.dir);
    if (info.name.startsWith("@teambot/")) continue;
    const id = `${info.name}@${info.version}`;
    const known = byId.get(id);
    if (known) {
      if (!known.shippedIn.includes(root.shippedIn)) known.shippedIn.push(root.shippedIn);
      if (known.files.length === 0 && info.files.length > 0) known.files = info.files;
      continue;
    }
    const verdict = judgeLicense(info.license, info.files);
    if (!verdict.ok) problems.push(`${id}: ${verdict.problem}`);
    byId.set(id, { ...info, shippedIn: [root.shippedIn], usedUnder: verdict.ok ? verdict.usedUnder : (info.license ?? "unknown") });
  }
  const packages = [...byId.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version, undefined, { numeric: true }));
  for (const p of packages) p.shippedIn.sort();
  return { packages, problems };
}

/** Package roots that an esbuild metafile's outputs carry code from (bytesInOutput > 0). */
export function bundledRoots(meta: { outputs: Record<string, { inputs: Record<string, { bytesInOutput: number }> }> }, baseDir: string): string[] {
  const roots = new Set<string>();
  for (const out of Object.values(meta.outputs)) {
    for (const [input, { bytesInOutput }] of Object.entries(out.inputs)) {
      const root = bytesInOutput > 0 ? packageRootOf(input, baseDir) : undefined;
      if (root) roots.add(root);
    }
  }
  return [...roots].sort();
}

/** The dashboard build's list (apps/web/vite.config.ts writes it into dist; electron-builder leaves it out). */
export const WEB_PACKAGES_FILE = "bundled-packages.json";

export function webBundledRoots(webDir: string): string[] {
  const file = join(webDir, "dist", WEB_PACKAGES_FILE);
  if (!existsSync(file)) throw new Error(`${file} is missing: build the dashboard first (pnpm --filter @teambot/web build)`);
  const list = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!Array.isArray(list) || !list.every((x) => typeof x === "string")) throw new Error(`${file} is not a list of package folders`);
  return (list as string[]).map((rel) => resolve(webDir, rel));
}

export interface OwnNotice {
  /** Workspace folder, e.g. "packages/memory". */
  source: string;
  text: string;
}

/** THIRD_PARTY_NOTICES.md of every shipped workspace package: code adapted from other projects into our sources. */
export function ownNotices(repoRoot: string, folders: readonly string[] = ["apps/server", "apps/desktop", "apps/web"]): OwnNotice[] {
  const dirs = [...folders, ...readdirSync(join(repoRoot, "packages"), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => `packages/${d.name}`)];
  const out: OwnNotice[] = [];
  for (const source of dirs.sort()) {
    const file = join(repoRoot, ...source.split("/"), "THIRD_PARTY_NOTICES.md");
    if (existsSync(file)) out.push({ source, text: readFileSync(file, "utf8").replace(/\r\n/g, "\n").trim() });
  }
  return out;
}

export interface RenderInput {
  product: string;
  version: string;
  packages: readonly ShippedPackage[];
  notices: readonly OwnNotice[];
  /** Dependencies replaced by a stub in the packed app (apps/desktop/src/packaging.ts ENGINE_STUBS), not shipped. */
  stubs?: readonly { name: string; reason: string }[];
  /** Full texts printed once for packages that ship no licence file, by SPDX id (e.g. Apache-2.0 from our LICENSE). */
  standardTexts?: Readonly<Record<string, string>>;
}

const RULE = "=".repeat(78);
const THIN = "-".repeat(78);

export function renderThirdPartyLicenses(input: RenderInput): string {
  const counts = new Map<string, number>();
  for (const p of input.packages) counts.set(p.usedUnder, (counts.get(p.usedUnder) ?? 0) + 1);
  const where = (Object.keys(SHIPPED_IN_TEXT) as ShippedIn[]).map((k) => `  ${k}: ${SHIPPED_IN_TEXT[k]} (${input.packages.filter((p) => p.shippedIn.includes(k)).length} packages)`);
  const lines: string[] = [
    `${input.product} ${input.version} - third-party licences`,
    "",
    `${input.product} itself is licensed under the Apache License 2.0: licenses/TeamBot-LICENSE.txt and`,
    "licenses/TeamBot-NOTICE.txt next to this file. Electron and Chromium ship their own licences in the install",
    "folder: LICENSE.electron.txt and LICENSES.chromium.html.",
    "",
    `This file lists the ${input.packages.length} npm packages whose code the app carries, with the licence each is used`,
    "under and the licence and notice files the package ships. Where a package offers a choice (\"MIT OR ...\"),",
    "the licence named under \"Used under\" applies. Shipped in:",
    ...where,
    "",
    "Licences: " + [...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([l, n]) => `${l} ${n}`).join(", "),
    "",
    RULE,
    "Packages",
    RULE,
    ...input.packages.map((p) => `${p.name}@${p.version}  ${p.usedUnder}  [${p.shippedIn.join(", ")}]`),
  ];
  if (input.stubs?.length) {
    lines.push("", "Not shipped: a dependency the app never calls is replaced by a small stub of TeamBot's own.");
    for (const s of input.stubs) lines.push(`  ${s.name}: ${s.reason}`);
  }
  if (input.notices.length > 0) {
    lines.push("", RULE, `Code adapted into ${input.product}'s own sources (THIRD_PARTY_NOTICES.md per package)`, RULE);
    for (const n of input.notices) lines.push("", `--- ${n.source} ---`, "", n.text);
  }
  const needStandard = new Set<string>();
  for (const p of input.packages) {
    lines.push("", RULE, `${p.name}@${p.version}`, RULE);
    lines.push(`Used under: ${p.usedUnder}${p.license && p.license !== p.usedUnder ? ` (package.json: ${p.license})` : ""}`);
    if (p.repository) lines.push(`Repository: ${p.repository}`);
    if (p.homepage) lines.push(`Homepage: ${p.homepage}`);
    if (p.author) lines.push(`Author: ${p.author}`);
    lines.push(`Shipped: ${p.shippedIn.map((k) => SHIPPED_IN_TEXT[k]).join("; ")}`);
    const note = PACKAGE_NOTES[p.name]?.(p.version);
    if (note) lines.push(`Note: ${note}`);
    if (p.files.length === 0) {
      const std = input.standardTexts?.[p.usedUnder];
      if (std !== undefined) needStandard.add(p.usedUnder);
      lines.push("", `The package ships no licence file. ${std !== undefined ? `The full ${p.usedUnder} text is printed once at the end of this file.` : `Its package.json names ${p.usedUnder}.`}`);
    }
    for (const f of p.files) lines.push("", `${THIN}`, f.name, THIN, f.text);
  }
  for (const id of [...needStandard].sort()) lines.push("", RULE, `Full text: ${id}`, RULE, input.standardTexts![id]!.trim());
  return `${lines.join("\n")}\n`;
}

/** The MIT licence text (SPDX "MIT"), for packages that name MIT but ship no licence file. */
export const MIT_TEXT = `MIT License

Copyright (c) the package's authors (see Author and Repository above)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

/** Licence texts printed once for packages without a licence file: MIT, and Apache-2.0 from TeamBot's own LICENSE. */
export function standardTexts(repoRoot: string): Record<string, string> {
  const own = readFileSync(join(repoRoot, "LICENSE"), "utf8").replace(/\r\n/g, "\n");
  const end = own.indexOf("END OF TERMS AND CONDITIONS");
  if (!/Apache License\s+Version 2\.0/.test(own) || end < 0) throw new Error(`${join(repoRoot, "LICENSE")} is not the Apache License 2.0 text`);
  return { MIT: MIT_TEXT, "Apache-2.0": own.slice(0, end + "END OF TERMS AND CONDITIONS".length) };
}

export interface ThirdPartyInput {
  repoRoot: string;
  product: string;
  version: string;
  roots: readonly { dir: string; shippedIn: ShippedIn }[];
  stubs?: readonly { name: string; reason: string }[];
}

/**
 * The THIRD_PARTY_LICENSES text for the packages at `roots`. Throws, listing every package concerned, when one has
 * no licence, a licence off the allowed list, or no licence file and no standard text we can print for it.
 */
export function thirdPartyLicenses(input: ThirdPartyInput): { text: string; packages: ShippedPackage[] } {
  const { packages, problems } = collectPackages(input.roots);
  const texts = standardTexts(input.repoRoot);
  for (const p of packages) {
    if (p.files.length === 0 && !problems.some((x) => x.startsWith(`${p.name}@${p.version}:`)) && texts[p.usedUnder] === undefined) {
      problems.push(`${p.name}@${p.version}: ships no licence file and there is no standard ${p.usedUnder} text to print`);
    }
  }
  if (problems.length > 0) throw new Error(`the app would ship packages whose licence we cannot ship or print:\n  ${problems.join("\n  ")}`);
  const text = renderThirdPartyLicenses({ product: input.product, version: input.version, packages, notices: ownNotices(input.repoRoot), standardTexts: texts, ...(input.stubs ? { stubs: input.stubs } : {}) });
  return { text, packages };
}
