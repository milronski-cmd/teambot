import { describe, expect, it } from "vitest";
import { runCommand } from "../src/util/process.ts";

describe("runCommand", () => {
  it("ends a timed-out command together with what it started", async () => {
    const script = "require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { stdio: 'inherit' }); setTimeout(() => {}, 6000);";
    const started = Date.now();
    const r = await runCommand(process.execPath, ["-e", script], { timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(process.platform === "win32" ? 4000 : 5900);
  }, 15_000);

  it("keeps multi-byte characters intact and caps the output", async () => {
    const r = await runCommand(process.execPath, ["-e", "process.stdout.write('é'.repeat(50000))"], { maxOutputBytes: 1000 });
    expect(r.code).toBe(0);
    expect(r.truncated).toBe(true);
    expect(r.stdout).toBe("é".repeat(1000));
  });
});
