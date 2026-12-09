import { mkdirSync, readFileSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { auditCode, auditFile, contentDigest, parseClawHubRef, parseGithubRef, parseSkillsShRef, readZip, scanText, skillFilesFromArchive } from "../src/index.ts";
import { readSupportFiles, safeJoin, syncSupportFiles } from "../src/folder.ts";
import { KeyedLock } from "../src/lock.ts";
import { ZipError } from "../src/zip.ts";
import { makeZip, tempHome } from "./helpers.ts";

const LIMITS = { maxEntries: 100, maxTotalBytes: 1_000_000, maxFileBytes: 100_000 };
const ids = (hints: { id: string }[]) => hints.map((h) => h.id);

describe("dynamic-loading audit (ported from Hermes skills_ast_audit)", () => {
  it("flags computed imports and getattr in Python but not literal ones", () => {
    const src = [
      "import importlib",
      "mod = __import__(name)",
      "os = __import__('os')",
      "fn = getattr(obj, attr)",
      "x = getattr(obj, 'field')",
      "m = importlib.import_module(name)",
      "cls = vars.__dict__[key]",
    ].join("\n");
    const hints = auditCode(src, "python");
    expect(hints.map((h) => [h.line, h.id])).toEqual([
      [1, "importlib_import"],
      [2, "dynamic_import_computed"],
      [4, "dynamic_getattr"],
      [6, "dynamic_import"],
      [7, "dict_access"],
    ]);
    expect(hints.every((h) => h.severity === "low")).toBe(true);
  });

  it("rates exec/eval of computed code high and ignores literal code, comments and strings", () => {
    const src = [
      "exec(payload)",
      "eval(\"1 + 1\")",
      "# exec(payload) in a comment",
      "doc = 'eval(user_input) in a string'",
      "text = \"\"\"",
      "exec(also_in_a_string)",
      "\"\"\"",
      "result = eval(expr)",
    ].join("\n");
    expect(auditCode(src, "python").map((h) => [h.line, h.id, h.severity])).toEqual([
      [1, "python_exec_computed", "high"],
      [8, "python_eval_computed", "high"],
    ]);
  });

  it("does not mistake obj.exec() or a line continuation inside a string for a call", () => {
    const src = "cursor.exec(query)\ns = 'first \\\nsecond'\nvalue = eval(code)";
    expect(auditCode(src, "python").map((h) => [h.line, h.id])).toEqual([[4, "python_eval_computed"]]);
  });

  it("flags new Function, computed eval, import() and require() in JavaScript", () => {
    const src = [
      "const f = new Function('a', body);",
      "eval(code);",
      "eval('2');",
      "const m = await import(name);",
      "const fs = await import('node:fs');",
      "const x = require(path);",
      "const y = require('path');",
      "// eval(x) in a comment",
      "const s = `eval(${x})`;",
    ].join("\n");
    expect(auditCode(src, "js").map((h) => [h.line, h.id, h.severity])).toEqual([
      [1, "js_new_function", "high"],
      [2, "js_eval_computed", "high"],
      [4, "js_dynamic_import", "low"],
      [6, "js_dynamic_require", "low"],
    ]);
  });

  it("audits fenced code blocks in Markdown with file line numbers", () => {
    const md = "# Skill\n\nRun this:\n\n```python\nimport os\nexec(cmd)\n```\n\n```bash\neval $x\n```\n";
    expect(auditFile(md, ".md").map((h) => [h.line, h.id])).toEqual([[7, "python_exec_computed"]]);
    expect(auditFile("eval(x)", ".txt")).toEqual([]);
  });

  it("feeds the scanner: computed exec in a script makes the folder warn", () => {
    const findings = scanText("import sys\nexec(sys.argv[1])\n", "scripts/run.py");
    expect(findings).toContainEqual(expect.objectContaining({ ruleId: "python_exec_computed", severity: "high", line: 2, file: "scripts/run.py" }));
  });
});

describe("zip reader", () => {
  it("reads stored and deflated members and verifies their checksums", () => {
    const files = readZip(makeZip({ "a.txt": { data: "stored", store: true }, "dir/b.md": "deflated ".repeat(50) }), LIMITS);
    expect(files.get("a.txt")!.toString()).toBe("stored");
    expect(files.get("dir/b.md")!.toString()).toBe("deflated ".repeat(50));
  });

  it("refuses paths that leave the folder", () => {
    for (const name of ["../evil.md", "/etc/passwd", "C:/Windows/x", "a/../../b"]) {
      expect(() => readZip(makeZip({ [name]: "x" }), LIMITS)).toThrow(expect.objectContaining({ reason: "unsafe-path" }));
    }
  });

  it("skips directories and symbolic links", () => {
    const files = readZip(makeZip({ "dir/": "", "link": { data: "/etc/passwd", store: true, symlink: true }, "ok.md": "fine" }), LIMITS);
    expect([...files.keys()]).toEqual(["ok.md"]);
  });

  it("stops zip bombs on the declared size and catches lying headers", () => {
    expect(() => readZip(makeZip({ "big.txt": "x".repeat(200_000) }), LIMITS)).toThrow(expect.objectContaining({ reason: "too-large" }));
    expect(() => readZip(makeZip({ "liar.txt": { data: "x".repeat(50_000), size: 10 } }), LIMITS)).toThrow(ZipError);
    expect(() => readZip(makeZip({ "bad.txt": { data: "hello", crc: 1 } }), LIMITS)).toThrow(/checksum/);
    expect(() => readZip(makeZip({ "a": "1", "b": "2", "c": "3" }), { ...LIMITS, maxEntries: 2 })).toThrow(expect.objectContaining({ reason: "too-large" }));
  });

  it("refuses encrypted archives and anything that is not a zip", () => {
    expect(() => readZip(makeZip({ "s.txt": { data: "x", flags: 0x801 } }), LIMITS)).toThrow(expect.objectContaining({ reason: "unsupported" }));
    expect(() => readZip(Buffer.from("just text, no archive"), LIMITS)).toThrow(expect.objectContaining({ reason: "invalid" }));
  });

  it("takes the shallowest SKILL.md as the skill root", () => {
    const files = readZip(makeZip({ "pkg/SKILL.md": "root", "pkg/references/r.md": "r", "pkg/nested/SKILL.md": "nested", "README.md": "outside" }), LIMITS);
    const skill = skillFilesFromArchive(files)!;
    expect([...skill.keys()].sort()).toEqual(["SKILL.md", "nested/SKILL.md", "references/r.md"]);
    expect(skill.get("SKILL.md")!.toString()).toBe("root");
    expect(skillFilesFromArchive(new Map([["x.md", Buffer.from("x")]]))).toBeUndefined();
  });
});

describe("source references", () => {
  it("parses GitHub refs", () => {
    expect(parseGithubRef("acme/skills/tools/pdf@v2")).toEqual({ owner: "acme", repo: "skills", path: "tools/pdf", ref: "v2" });
    expect(parseGithubRef("https://github.com/acme/skills/tree/main/pdf/SKILL.md")).toEqual({ owner: "acme", repo: "skills", path: "pdf", ref: "main" });
    expect(parseGithubRef("acme")).toBeUndefined();
    expect(parseGithubRef("ftp://example.com/x")).toBeUndefined();
  });

  it("parses skills.sh refs", () => {
    expect(parseSkillsShRef("https://skills.sh/anthropics/skills/pdf")).toEqual({ owner: "anthropics", repo: "skills", skill: "pdf" });
    expect(parseSkillsShRef("https://www.skills.sh/skills/acme/repo/seo-audit/")).toEqual({ owner: "acme", repo: "repo", skill: "seo-audit" });
    expect(parseSkillsShRef("skills-sh/acme/repo/x")).toEqual({ owner: "acme", repo: "repo", skill: "x" });
    expect(parseSkillsShRef("https://skills.sh/acme")).toBeUndefined();
  });

  it("parses ClawHub refs and refuses odd slugs", () => {
    expect(parseClawHubRef("https://clawhub.ai/acme/skills/lead-finder")).toEqual({ owner: "acme", slug: "lead-finder" });
    expect(parseClawHubRef("https://clawhub.ai/skills/lead-finder")).toEqual({ slug: "lead-finder" });
    expect(parseClawHubRef("clawhub/@acme/lead-finder")).toEqual({ owner: "acme", slug: "lead-finder" });
    expect(parseClawHubRef("clawhub/lead-finder")).toEqual({ slug: "lead-finder" });
    expect(parseClawHubRef("clawhub/..")).toBeUndefined();
    expect(parseClawHubRef("https://example.com/skills/x")).toBeUndefined();
  });
});

describe("folders", () => {
  it("keeps paths inside the root", () => {
    const root = tempHome();
    expect(safeJoin(root, "references/a.md")).toBe(join(root, "references", "a.md"));
    expect(() => safeJoin(root, "../x")).toThrow();
    expect(() => safeJoin(root, "a/../../x")).toThrow();
  });

  it("snapshots support files and syncs a folder back to a snapshot", () => {
    const dir = join(tempHome(), "s");
    mkdirSync(join(dir, "references"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: s\n---\n");
    writeFileSync(join(dir, "references", "a.md"), "A1");
    writeFileSync(join(dir, "scripts", "run.py"), "print(1)");
    const snap = readSupportFiles(dir)!;
    expect([...snap.keys()].sort()).toEqual(["references/a.md", "scripts/run.py"]);
    const before = contentDigest(dir);
    writeFileSync(join(dir, "references", "a.md"), "A2");
    writeFileSync(join(dir, "references", "new.md"), "new");
    expect(contentDigest(dir)).not.toBe(before);
    syncSupportFiles(dir, snap);
    expect(readFileSync(join(dir, "references", "a.md"), "utf8")).toBe("A1");
    expect(existsSync(join(dir, "references", "new.md"))).toBe(false);
    expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toContain("name: s");
    expect(contentDigest(dir)).toBe(before);
    syncSupportFiles(dir, new Map());
    expect(existsSync(join(dir, "scripts"))).toBe(false);
    expect(existsSync(join(dir, "SKILL.md"))).toBe(true);
  });

  it("does not snapshot through links", () => {
    const dir = join(tempHome(), "s");
    const outside = join(tempHome(), "secret.txt");
    writeFileSync(outside, "secret");
    mkdirSync(join(dir, "references"), { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "x");
    try {
      symlinkSync(outside, join(dir, "references", "leak.txt"), "file");
    } catch {
      return; // creating links needs developer mode on Windows
    }
    expect(readSupportFiles(dir)!.has("references/leak.txt")).toBe(false);
  });
});

describe("keyed lock", () => {
  it("runs work for one key in order and other keys in parallel, and survives failures", async () => {
    const lock = new KeyedLock();
    const log: string[] = [];
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const job = (key: string, name: string, ms: number, fail = false) =>
      lock.run(key, async () => {
        log.push(`start ${name}`);
        await wait(ms);
        log.push(`end ${name}`);
        if (fail) throw new Error(name);
        return name;
      });
    const results = await Promise.allSettled([job("a", "a1", 30, true), job("a", "a2", 1), job("b", "b1", 5)]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
    expect(log.indexOf("end a1")).toBeLessThan(log.indexOf("start a2"));
    expect(log.indexOf("start b1")).toBeLessThan(log.indexOf("end a1"));
    expect(lock.size).toBe(0);
  });
});
