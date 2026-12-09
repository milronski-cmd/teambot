import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  bundledRoots, collectPackages, judgeLicense, licenseFromText, MIT_TEXT, packageRootOf, standardTexts, thirdPartyLicenses, webBundledRoots,
  WEB_PACKAGES_FILE, type ShippedIn,
} from "../src/licenses.ts";
import { tempDirs } from "./temp-dirs.ts";

const tempDir = tempDirs("tb-desktop-licenses-");
const REPO = resolve(import.meta.dirname, "..", "..", "..");
const APACHE = standardTexts(REPO)["Apache-2.0"]!;

const write = (path: string, text: string) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
/** A package folder the way pnpm lays it out: node_modules/.pnpm/<id>/node_modules/<name>. */
const pkg = (root: string, name: string, version: string, manifest: Record<string, unknown>, files: Record<string, string> = {}) => {
  const dir = join(root, "node_modules", ".pnpm", `${name.replace("/", "+")}@${version}`, "node_modules", ...name.split("/"));
  write(join(dir, "package.json"), JSON.stringify({ name, version, ...manifest }));
  for (const [file, text] of Object.entries(files)) write(join(dir, file), text);
  return dir;
};
const MIT_FILE = "MIT License\n\nCopyright (c) 2024 Someone\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software, to deal in the Software without restriction. The above copyright notice and this permission notice shall be included in all copies.";

describe("licence expressions", () => {
  it("allows permissive licences, takes the allowed branch of an OR and needs every part of an AND", () => {
    expect(judgeLicense("MIT")).toEqual({ ok: true, usedUnder: "MIT" });
    expect(judgeLicense("(MIT OR EUPL-1.1+)")).toEqual({ ok: true, usedUnder: "MIT" });
    expect(judgeLicense("(GPL-3.0-only OR Apache-2.0)")).toEqual({ ok: true, usedUnder: "Apache-2.0" });
    expect(judgeLicense("(MIT AND Zlib)")).toEqual({ ok: true, usedUnder: "MIT AND Zlib" });
    expect(judgeLicense("Apache-2.0 WITH LLVM-exception")).toEqual({ ok: true, usedUnder: "Apache-2.0" });
    expect(judgeLicense("(MIT AND (BSD-3-Clause OR GPL-2.0))")).toEqual({ ok: true, usedUnder: "MIT AND BSD-3-Clause" });
  });

  it("refuses copyleft, proprietary, custom and unknown licences", () => {
    expect(judgeLicense("GPL-3.0-or-later")).toMatchObject({ ok: false, problem: expect.stringMatching(/cannot ship/) });
    expect(judgeLicense("LGPL-2.1")).toMatchObject({ ok: false });
    expect(judgeLicense("AGPL-3.0")).toMatchObject({ ok: false });
    expect(judgeLicense("SSPL-1.0")).toMatchObject({ ok: false });
    expect(judgeLicense("UNLICENSED")).toMatchObject({ ok: false });
    expect(judgeLicense("(MIT AND GPL-2.0)")).toMatchObject({ ok: false });
    expect(judgeLicense("SEE LICENSE IN LICENSE.txt")).toMatchObject({ ok: false, problem: expect.stringMatching(/custom/) });
    expect(judgeLicense("WTFPL")).toMatchObject({ ok: false, problem: expect.stringMatching(/not a licence on the allowed list/) });
    expect(judgeLicense("(MIT OR")).toMatchObject({ ok: false });
    expect(judgeLicense(undefined, [])).toMatchObject({ ok: false, problem: expect.stringMatching(/no licence/) });
  });

  it("reads the licence from the file when package.json names none", () => {
    expect(licenseFromText(MIT_FILE)).toBe("MIT");
    expect(licenseFromText(APACHE)).toBe("Apache-2.0");
    expect(licenseFromText("Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted")).toBe("ISC");
    expect(licenseFromText("Redistribution and use in source and binary forms ... Neither the name of the copyright holder")).toBe("BSD-3-Clause");
    expect(licenseFromText("All rights reserved.")).toBeUndefined();
    expect(judgeLicense(undefined, [{ name: "LICENSE", text: MIT_FILE }])).toEqual({ ok: true, usedUnder: "MIT" });
  });
});

describe("shipped packages", () => {
  it("finds the package folder of a bundled file, our own sources and virtual modules have none", () => {
    const base = resolve("C:/repo/apps/desktop");
    expect(packageRootOf("../../node_modules/.pnpm/zod@4.6.7/node_modules/zod/v4/core/core.js", base)).toBe(resolve("C:/repo/node_modules/.pnpm/zod@4.6.7/node_modules/zod"));
    expect(packageRootOf("..\\..\\node_modules\\.pnpm\\@ai-sdk+openai@4\\node_modules\\@ai-sdk\\openai\\dist\\index.mjs", base)).toBe(
      resolve("C:/repo/node_modules/.pnpm/@ai-sdk+openai@4/node_modules/@ai-sdk/openai"),
    );
    expect(packageRootOf("../../packages/engine/src/runtime.ts", base)).toBeUndefined();
    expect(packageRootOf("\0commonjsHelpers.js", base)).toBeUndefined();
    expect(packageRootOf("<define:process.env>", base)).toBeUndefined();
    const meta = {
      outputs: {
        "dist/server.mjs": { inputs: { "../../node_modules/a/index.js": { bytesInOutput: 10 }, "../../node_modules/b/types.js": { bytesInOutput: 0 }, "src/x.ts": { bytesInOutput: 5 } } },
        "dist/main.mjs": { inputs: { "../../node_modules/a/other.js": { bytesInOutput: 3 } } },
      },
    };
    expect(bundledRoots(meta, base)).toEqual([resolve("C:/repo/node_modules/a")]);
  });

  it("one entry per name@version with every place it ships in, our workspace packages left out", () => {
    const root = tempDir();
    const a1 = pkg(root, "@scope/a", "1.0.0", { license: "MIT", repository: { url: "git+https://github.com/x/a.git" }, author: { name: "Ann" } }, { LICENSE: MIT_FILE });
    const a2 = join(root, "peer-variant", "node_modules", "@scope", "a");
    write(join(a2, "package.json"), JSON.stringify({ name: "@scope/a", version: "1.0.0", license: "MIT" }));
    const b = pkg(root, "b", "2.0.0", { licenses: [{ type: "MIT" }, { type: "Apache-2.0" }] }, { "LICENSE-MIT": MIT_FILE, NOTICE: "b notice", "license-apache.txt": APACHE, "ThirdPartyNotices.txt": "bundled zlib", "README.md": "readme" });
    const ours = pkg(root, "@teambot/contracts", "5.0.0", { license: "Apache-2.0" });
    const r = collectPackages([
      { dir: a1, shippedIn: "app" },
      { dir: a2, shippedIn: "dashboard" },
      { dir: b, shippedIn: "engine-modules" },
      { dir: ours, shippedIn: "app" },
    ]);
    expect(r.problems).toEqual([]);
    expect(r.packages.map((p) => [p.name, p.version, p.usedUnder, p.shippedIn])).toEqual([
      ["@scope/a", "1.0.0", "MIT", ["app", "dashboard"]],
      ["b", "2.0.0", "MIT", ["engine-modules"]],
    ]);
    expect(r.packages[0]).toMatchObject({ repository: "https://github.com/x/a", author: "Ann" });
    expect(r.packages[1]!.files.map((f) => f.name)).toEqual(["LICENSE-MIT", "NOTICE", "ThirdPartyNotices.txt", "license-apache.txt"]);
  });

  it("the dashboard's package list resolves against apps/web and must exist", () => {
    const web = tempDir();
    expect(() => webBundledRoots(web)).toThrow(/build the dashboard first/);
    write(join(web, "dist", WEB_PACKAGES_FILE), JSON.stringify(["../../node_modules/.pnpm/react@19/node_modules/react"]));
    expect(webBundledRoots(web)).toEqual([resolve(web, "../../node_modules/.pnpm/react@19/node_modules/react")]);
  });
});

describe("THIRD_PARTY_LICENSES.txt", () => {
  const repoWith = (root: string) => {
    write(join(root, "LICENSE"), `${APACHE}\n\n   Copyright 2026 TeamBot contributors\n`);
    write(join(root, "packages", "memory", "THIRD_PARTY_NOTICES.md"), "# Third-party notices\nPorted from Hermes Agent (MIT, Copyright (c) 2025 Nous Research).");
    write(join(root, "apps", "web", "THIRD_PARTY_NOTICES.md"), "Adapted from T3 Code (MIT).");
    return root;
  };

  it("carries every package's licence and notice files, our adapted-code notices, and standard texts where a package has no file", () => {
    const root = repoWith(tempDir());
    const roots: { dir: string; shippedIn: ShippedIn }[] = [
      { dir: pkg(root, "zod", "4.6.7", { license: "MIT", homepage: "https://zod.dev" }, { LICENSE: MIT_FILE.replace("Someone", "Colin McDonnell") }), shippedIn: "app" as const },
      { dir: pkg(root, "ai", "7.1.1", { license: "Apache-2.0" }, { LICENSE: APACHE, NOTICE: "Vercel AI SDK notice" }), shippedIn: "app" as const },
      { dir: pkg(root, "provider-utils", "5.0.0", { license: "Apache-2.0" }), shippedIn: "app" as const },
      { dir: pkg(root, "react-remove-scroll-bar", "2.3.8", { license: "MIT", author: "Anton Korzunov" }), shippedIn: "dashboard" as const },
      { dir: pkg(root, "mailsplit", "5.4.31", { license: "(MIT OR EUPL-1.1+)" }, { "LICENSE.MIT": MIT_FILE, "LICENSE.EUPL-1.2": "EUPL text" }), shippedIn: "app" as const },
    ];
    roots.push({ dir: pkg(root, "onnxruntime-node", "1.30.0", { license: "MIT" }), shippedIn: "engine-modules" as const });
    const stubs = [{ name: "sharp", reason: "image inputs only" }];
    const { text, packages } = thirdPartyLicenses({ repoRoot: root, product: "TeamBot", version: "5.0.0", roots, stubs });
    expect(packages).toHaveLength(6);
    expect(text).toContain("Not shipped: a dependency the app never calls is replaced by a small stub of TeamBot's own.\n  sharp: image inputs only");
    expect(text).toContain("Note: its native onnxruntime library contains third-party components, which Microsoft lists with their licences in https://github.com/microsoft/onnxruntime/blob/v1.30.0/ThirdPartyNotices.txt");
    expect(text).toMatch(/^TeamBot 5\.0\.0 - third-party licences/);
    expect(text).toContain("LICENSE.electron.txt and LICENSES.chromium.html");
    expect(text).toContain("Licences: MIT 4, Apache-2.0 2");
    expect(text).toContain("zod@4.6.7  MIT  [app]");
    expect(text).toContain("Copyright (c) 2024 Colin McDonnell");
    expect(text).toContain("Vercel AI SDK notice");
    expect(text).toContain("Used under: MIT (package.json: (MIT OR EUPL-1.1+))");
    expect(text).toContain("--- packages/memory ---");
    expect(text).toContain("Copyright (c) 2025 Nous Research");
    expect(text).toContain("--- apps/web ---");
    expect(text).toContain("The full Apache-2.0 text is printed once at the end of this file.");
    expect(text).toContain("The full MIT text is printed once at the end of this file.");
    expect(text.split("Full text: Apache-2.0")).toHaveLength(2);
    expect(text).toContain(MIT_TEXT.split("\n").at(-1)!);
    expect(text).not.toContain("TeamBot contributors");
  });

  it("stops the pack and names every package whose licence cannot ship or cannot be printed", () => {
    const root = repoWith(tempDir());
    const roots = [
      { dir: pkg(root, "fine", "1.0.0", { license: "ISC" }, { LICENSE: "ISC text" }), shippedIn: "app" as const },
      { dir: pkg(root, "copyleft", "1.0.0", { license: "GPL-3.0" }, { COPYING: "GPL" }), shippedIn: "engine-modules" as const },
      { dir: pkg(root, "nolicence", "1.0.0", {}), shippedIn: "dashboard" as const },
      { dir: pkg(root, "bsd-no-file", "1.0.0", { license: "BSD-3-Clause" }), shippedIn: "app" as const },
    ];
    let error = "";
    try {
      thirdPartyLicenses({ repoRoot: root, product: "TeamBot", version: "5.0.0", roots });
    } catch (err) {
      error = (err as Error).message;
    }
    expect(error).toMatch(/cannot ship or print/);
    expect(error).toContain("copyleft@1.0.0: GPL-3.0 is a licence we cannot ship");
    expect(error).toContain("nolicence@1.0.0: no licence in package.json and no recognisable licence file");
    expect(error).toContain("bsd-no-file@1.0.0: ships no licence file and there is no standard BSD-3-Clause text to print");
    expect(error).not.toContain("fine@");
  });
});
