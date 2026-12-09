import { lstatSync, readdirSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * `rmSync(path, { recursive: true, force: true })` that never enters a link and does not leave the folder behind.
 * Node 24 (the runtime of Electron 45, so of the installed app) on Windows throws on a directory junction that points
 * back up the tree, and returns without error but leaves the folder when a junction's target is gone; Node 26 does
 * neither. Whatever rmSync leaves is removed entry by entry; when that fails too, rmSync's own error is thrown.
 */
export function removeTree(path: string, opts: { maxRetries?: number } = {}): void {
  let first: unknown;
  try {
    rmSync(path, { recursive: true, force: true, ...(opts.maxRetries ? { maxRetries: opts.maxRetries } : {}) });
  } catch (err) {
    first = err;
  }
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  try {
    removeEntry(path);
  } catch (err) {
    throw first ?? err;
  }
}

/** Removes one entry: a link (also a junction) is unlinked and never entered, a folder is emptied first. */
export function removeEntry(path: string): void {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink()) {
    try {
      unlinkSync(path);
    } catch {
      rmdirSync(path);
    }
    return;
  }
  if (!st.isDirectory()) return unlinkSync(path);
  for (const name of readdirSync(path)) removeEntry(join(path, name));
  rmdirSync(path);
}
