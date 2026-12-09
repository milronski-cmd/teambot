import { existsSync, mkdirSync, mkdtempSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeEntry, removeTree } from "../src/index.ts";

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) removeTree(dir);
});

/**
 * A folder as an agent or a downloaded skill can leave it: a junction back up the tree, a junction whose target is
 * gone, and a junction to a folder outside. Directory junctions need no admin rights on Windows; elsewhere they are
 * plain symlinks.
 */
function tangled() {
  const base = mkdtempSync(join(tmpdir(), "tb-store-"));
  made.push(base);
  const outside = join(base, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "keep");
  const tree = join(base, "tree");
  mkdirSync(join(tree, "sub"), { recursive: true });
  writeFileSync(join(tree, "sub", "file.txt"), "x");
  symlinkSync(tree, join(tree, "sub", "loop"), "junction");
  symlinkSync(outside, join(tree, "outside-link"), "junction");
  const gone = join(base, "gone");
  mkdirSync(gone);
  symlinkSync(gone, join(tree, "dangling"), "junction");
  rmdirSync(gone);
  return { tree, keep: join(outside, "keep.txt") };
}

describe("removeTree", () => {
  it("removes a folder with a link loop, a dangling link and a link outside, and never enters a link", () => {
    const { tree, keep } = tangled();
    removeTree(tree);
    expect(existsSync(tree)).toBe(false);
    expect(existsSync(keep)).toBe(true);
  });

  it("the entry-by-entry fallback (what runs when Node 24's rmSync leaves the folder) does the same", () => {
    const { tree, keep } = tangled();
    removeEntry(tree);
    expect(existsSync(tree)).toBe(false);
    expect(existsSync(keep)).toBe(true);
  });

  it("a path that does not exist is fine, like rmSync with force", () => {
    expect(() => removeTree(join(tmpdir(), "tb-store-does-not-exist"))).not.toThrow();
  });
});
