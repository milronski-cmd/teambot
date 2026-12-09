import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installChromiumCommand } from "../src/browser/install.ts";
import { runCommand } from "../src/util/process.ts";

/** Electron's own binary from the desktop app's devDependency, when it is installed (its postinstall downloads it). */
function electronBinary(): string | undefined {
  try {
    const path = createRequire(join(import.meta.dirname, "..", "..", "..", "apps", "desktop", "package.json"))("electron") as unknown;
    return typeof path === "string" && existsSync(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

describe("installChromiumCommand", () => {
  it("runs playwright's CLI with plain Node as is", () => {
    const cmd = installChromiumCommand({ execPath: "C:\\node\\node.exe" });
    expect(cmd.command).toBe("C:\\node\\node.exe");
    expect(cmd.args.slice(1)).toEqual(["install", "chromium"]);
    expect(existsSync(cmd.args[0]!)).toBe(true);
    expect(cmd.env).toBeUndefined();
  });

  it("inside Electron sets ELECTRON_RUN_AS_NODE, or the app would start a second TeamBot", () => {
    const cmd = installChromiumCommand({ execPath: "C:\\Programs\\TeamBot\\TeamBot.exe", electron: "45.6.1" });
    expect(cmd.command).toBe("C:\\Programs\\TeamBot\\TeamBot.exe");
    expect(cmd.env).toEqual({ ELECTRON_RUN_AS_NODE: "1" });
  });

  const electron = electronBinary();
  it.skipIf(!electron)("Electron's executable with that environment runs the CLI as Node", async () => {
    const cmd = installChromiumCommand({ execPath: electron!, electron: "45" });
    const r = await runCommand(cmd.command, [cmd.args[0]!, "--version"], { env: { ...cmd.env }, timeoutMs: 30_000 });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^Version \d+\.\d+/);
  }, 40_000);
});
