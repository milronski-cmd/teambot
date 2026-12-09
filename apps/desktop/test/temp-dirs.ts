import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll } from "vitest";

/** Makes temp dirs named `<prefix>XXXXXX` and removes them after the tests of the file (or describe) that called it. */
export function tempDirs(prefix: string): () => string {
  const made: string[] = [];
  afterAll(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return () => {
    // The long form: a Windows temp folder can be an 8.3 short path (C:\Users\RUNNER~1\…) that realpath expands.
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
    made.push(dir);
    return dir;
  };
}
