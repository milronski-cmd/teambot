import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Db } from "@teambot/store";
import { createMcpHub, type TeamBotMcpHub } from "../src/index.ts";
import { findOnPath, mergeEnv, resolveLaunch, shimTarget } from "../src/launch.ts";
import { isAlive } from "../src/stdio.ts";
import { FakeGate, FakeVault, waitFor } from "./helpers.ts";

const TREE_FIXTURE = fileURLToPath(new URL("./fixtures/tree-server.mjs", import.meta.url));
const dirs: string[] = [];
const hubs: TeamBotMcpHub[] = [];
afterEach(async () => {
  await Promise.all(hubs.splice(0).map((h) => h.close()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tb-mcp-launch-"));
  dirs.push(dir);
  return dir;
}

function write(path: string, text: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
}

/** The shim `npm install -g` writes (cmd-shim). */
const npmShim = (script: string) => `@ECHO off\r
GOTO start\r
:find_dp0\r
SET dp0=%~dp0\r
EXIT /b\r
:start\r
SETLOCAL\r
CALL :find_dp0\r
\r
IF EXIST "%dp0%\\node.exe" (\r
  SET "_prog=%dp0%\\node.exe"\r
) ELSE (\r
  SET "_prog=node"\r
  SET PATHEXT=%PATHEXT:;.JS;=;%\r
)\r
\r
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${script}" %*\r
`;

/** The npx.cmd that ships with Node. */
const nodeNpxShim = `:: Created by npm, please don't edit manually.\r
@ECHO OFF\r
\r
SETLOCAL\r
\r
SET "NODE_EXE=%~dp0\\node.exe"\r
IF NOT EXIST "%NODE_EXE%" (\r
  SET "NODE_EXE=node"\r
)\r
\r
SET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"\r
SET "NPX_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npx-cli.js"\r
FOR /F "delims=" %%F IN ('CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"') DO (\r
  SET "NPM_PREFIX_NPX_CLI_JS=%%F\\node_modules\\npm\\bin\\npx-cli.js"\r
)\r
IF EXIST "%NPM_PREFIX_NPX_CLI_JS%" (\r
  SET "NPX_CLI_JS=%NPM_PREFIX_NPX_CLI_JS%"\r
)\r
\r
"%NODE_EXE%" "%NPX_CLI_JS%" %*\r
`;

// npm cmd shims, PATHEXT and case-insensitive lookups on the real file system: Windows behaviour, tested on Windows.
describe.runIf(process.platform === "win32")("starting servers without their cmd shim (Windows)", () => {
  it("starts the script of an npm-installed command with Node, keeping the arguments", () => {
    const dir = tempDir();
    const script = write(join(dir, "node_modules", "fs-server", "dist", "index.js"), "");
    write(join(dir, "fs-server.cmd"), npmShim("node_modules\\fs-server\\dist\\index.js"));
    const env = { PATH: `C:\\nowhere;${dir}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" };
    const launch = resolveLaunch("fs-server", ["--root", "C:\\data & more"], env, { platform: "win32" });
    expect(launch.args).toEqual([script, "--root", "C:\\data & more"]);
    expect(launch.command).toMatch(/node(\.exe)?$/i);
  });

  it("prefers the node.exe next to the shim, like the shim does", () => {
    const dir = tempDir();
    const node = write(join(dir, "node.exe"), "");
    const script = write(join(dir, "node_modules", "s", "cli.mjs"), "");
    write(join(dir, "s.cmd"), npmShim("node_modules\\s\\cli.mjs"));
    expect(resolveLaunch(join(dir, "s"), [], { PATHEXT: ".CMD" }, { platform: "win32" })).toEqual({ command: node, args: [script] });
  });

  it("reads Node's own npx.cmd and prefers an npm updated in %APPDATA%", () => {
    const dir = tempDir();
    const bundled = write(join(dir, "nodejs", "node_modules", "npm", "bin", "npx-cli.js"), "");
    const shim = write(join(dir, "nodejs", "npx.cmd"), nodeNpxShim);
    expect(shimTarget(shim, { APPDATA: join(dir, "AppData") })).toBe(bundled);
    const updated = write(join(dir, "AppData", "npm", "node_modules", "npm", "bin", "npx-cli.js"), "");
    expect(shimTarget(shim, { APPDATA: join(dir, "AppData") })).toBe(updated);
  });

  it("leaves programs, unknown batch files, missing commands and other platforms alone", () => {
    const dir = tempDir();
    const exe = write(join(dir, "server.exe"), "");
    write(join(dir, "custom.cmd"), "@echo off\r\nstart-something %*\r\n");
    write(join(dir, "broken.cmd"), npmShim("node_modules\\gone\\index.js"));
    const env = { PATH: dir, PATHEXT: ".EXE;.CMD" };
    expect(findOnPath("server", env)?.toLowerCase()).toBe(exe.toLowerCase());
    expect(resolveLaunch("server", ["a"], env, { platform: "win32" })).toEqual({ command: "server", args: ["a"] });
    expect(resolveLaunch("custom", ["a"], env, { platform: "win32" })).toEqual({ command: "custom", args: ["a"] });
    expect(resolveLaunch("broken", [], env, { platform: "win32" })).toEqual({ command: "broken", args: [] });
    expect(resolveLaunch("nothing-here", [], env, { platform: "win32" })).toEqual({ command: "nothing-here", args: [] });
    write(join(dir, "fs-server.cmd"), npmShim("node_modules\\fs-server\\index.js"));
    write(join(dir, "node_modules", "fs-server", "index.js"), "");
    expect(resolveLaunch("fs-server", [], env, { platform: "linux" })).toEqual({ command: "fs-server", args: [] });
  });

  it("merges environments with Windows' case-insensitive names", () => {
    expect(mergeEnv({ Path: "C:\\a", TEMP: "t" }, { PATH: "C:\\b" })).toEqual({ PATH: "C:\\b", TEMP: "t" });
  });

  it.runIf(process.platform === "win32")("runs a shim-installed server as a direct child of the engine and stops it", async () => {
    const dir = tempDir();
    write(join(dir, "node_modules", "tree", "bin", "server.mjs"), `await import(${JSON.stringify(pathToFileURL(TREE_FIXTURE).href)});\n`);
    write(join(dir, "tree-server.cmd"), npmShim("node_modules\\tree\\bin\\server.mjs"));
    const pidFile = join(dir, "server.pid");
    const hub = createMcpHub({ db: Db.memory(), vault: new FakeVault(), options: { startupTimeoutMs: 10_000 } });
    hubs.push(hub);
    await hub.upsert({ id: "tree", label: "Tree", enabled: true, transport: { kind: "stdio", command: join(dir, "tree-server"), env: { TREE_PID_FILE: pidFile } } });
    await hub.connectAll(new FakeGate());
    expect(hub.status("tree")[0]!.state).toBe("connected");
    const { pid, ppid } = JSON.parse(readFileSync(pidFile, "utf8")) as { pid: number; ppid: number };
    // No cmd.exe in between: the server sits in Node's kill-on-close job and ends with the engine, even on a crash.
    expect(ppid).toBe(process.pid);
    await hub.close();
    await waitFor(() => !isAlive(pid), 5_000, "server gone");
  }, 20_000);
});
