import { mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

const IMAGE = /\.(png|jpe?g)$/i;
let counter = 0;

/** A new, unique screenshot path in `<workspace>/screenshots` (folder created). */
export function screenshotPath(workspace: string, at: Date, prefix: string, ext: "png" | "jpg"): string {
  const dir = join(workspace, "screenshots");
  mkdirSync(dir, { recursive: true });
  counter = (counter + 1) % 1000;
  return join(dir, `${prefix}${at.toISOString().replace(/[:.]/g, "-")}-${String(counter).padStart(3, "0")}.${ext}`);
}

/** Keeps the newest `keep` screenshots of a workspace and deletes the rest. Returns how many were deleted. */
export function pruneScreenshots(workspace: string, keep: number): number {
  const dir = join(workspace, "screenshots");
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => IMAGE.test(n));
  } catch {
    return 0;
  }
  if (names.length <= keep) return 0;
  const files = names.flatMap((name) => {
    try {
      const st = statSync(join(dir, name));
      return st.isFile() ? [{ name, mtime: st.mtimeMs }] : [];
    } catch {
      return [];
    }
  });
  files.sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  let deleted = 0;
  for (const f of files.slice(Math.max(0, keep))) {
    try {
      rmSync(join(dir, f.name), { force: true });
      deleted++;
    } catch {}
  }
  return deleted;
}
