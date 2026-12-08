import { afterEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDrivers, launchFromShim, locateCli } from "../src/index.ts";
import { childEnv } from "../src/proc.ts";
import type { ManagedDriver } from "../src/types.ts";
import { fixture, nodeLaunch, readLog, request, tempDir } from "./helpers.ts";

const drivers: ManagedDriver[] = [];
afterEach(async () => {
  await Promise.all(drivers.splice(0).map((d) => d.close()));
});

const NPM_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0

IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)

endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake\\cli.mjs" %*
`;

const PNPM_SHIM = `@SETLOCAL
@IF NOT DEFINED NODE_PATH (
  @SET "NODE_PATH=x"
)
@IF EXIST "%~dp0\\node.exe" (
  "%~dp0\\node.exe"  "%~dp0\\..\\lib\\fake\\cli.mjs" %*
) ELSE (
  @SET PATHEXT=%PATHEXT:;.JS;=;%
  node  "%~dp0\\..\\lib\\fake\\cli.mjs" %*
)
`;

describe("createDrivers", () => {
  it("returns Claude Code, Codex and the known ACP agents, configurable", () => {
    const all = createDrivers({ env: {} });
    drivers.push(...all);
    expect(all.map((d) => d.id)).toEqual(["cli:claude-code", "cli:codex", "acp:gemini", "acp:hermes", "acp:opencode", "acp:grok", "acp:qwen", "acp:copilot"]);
    const some = createDrivers({ env: {}, codex: false, acpDefaults: false, acp: [{ name: "my-agent", command: "my-agent", args: ["acp"] }] });
    drivers.push(...some);
    expect(some.map((d) => d.id)).toEqual(["cli:claude-code", "acp:my-agent"]);
  });

  it("gives every driver the same MCP toolset (OpenMausBot #1314: Hermes bots lacked the delegation tools)", async () => {
    const log = join(tempDir(), "log.jsonl");
    const servers = [
      { id: "teambot", label: "TeamBot", enabled: true, transport: { kind: "stdio" as const, command: "node", args: ["tb.js"], env: { T: "1" } } },
      { id: "teambot-delegation", label: "Delegation", enabled: true, transport: { kind: "stdio" as const, command: "node", args: ["dl.js"] } },
    ];
    const all = createDrivers({
      env: { ...process.env, FAKE_LOG: log },
      claude: { launch: nodeLaunch("fake-claude.mjs") },
      codex: { launch: nodeLaunch("fake-codex.mjs") },
      acpDefaults: false,
      acp: [{ name: "hermes", command: "hermes", launch: nodeLaunch("fake-acp.mjs"), args: ["acp"] }],
    });
    drivers.push(...all);
    for (const d of all) expect((await d.run(request({ mcpServers: servers }).req)).finish).toBe("stop");
    const entries = readLog(log);
    const claude = Object.keys(entries.find((e) => e.kind === "spawn" && e.mcp)!.mcp).sort();
    const codexConfig = entries.find((e) => e.kind === "in" && e.msg.method === "thread/start")!.msg.params.config as Record<string, unknown>;
    const codex = Object.keys(codexConfig).filter((k) => k.endsWith(".command")).map((k) => k.split(".")[1]).sort();
    const acp = (entries.find((e) => e.kind === "in" && e.msg.method === "session/new")!.msg.params.mcpServers as { name: string }[]).map((s) => s.name).sort();
    expect(claude).toEqual(["teambot", "teambot-delegation"]);
    expect(codex).toEqual(claude);
    expect(acp).toEqual(claude);
  });

  it("does nothing when the run is already stopped: no CLI process, no quota", async () => {
    const log = join(tempDir(), "log.jsonl");
    const all = createDrivers({
      env: { ...process.env, FAKE_LOG: log },
      claude: { launch: nodeLaunch("fake-claude.mjs") },
      codex: { launch: nodeLaunch("fake-codex.mjs") },
      acpDefaults: false,
      acp: [{ name: "fake", command: "fake", launch: nodeLaunch("fake-acp.mjs") }],
    });
    drivers.push(...all);
    const ac = new AbortController();
    ac.abort();
    for (const d of all) {
      const r = request({ signal: ac.signal });
      expect(await d.run(r.req)).toMatchObject({ finish: "stopped", usage: { inputTokens: 0, outputTokens: 0 } });
      expect(r.events).toEqual([]);
    }
    expect(readLog(log)).toEqual([]);
  });

  it("refuses a missing working folder instead of running the agent somewhere else", async () => {
    const log = join(tempDir(), "log.jsonl");
    const all = createDrivers({
      env: { ...process.env, FAKE_LOG: log },
      claude: { launch: nodeLaunch("fake-claude.mjs") },
      codex: { launch: nodeLaunch("fake-codex.mjs") },
      acpDefaults: false,
      acp: [{ name: "fake", command: "fake", launch: nodeLaunch("fake-acp.mjs") }],
    });
    drivers.push(...all);
    for (const d of all) {
      const res = await d.run(request({ cwd: join(tempDir(), "does-not-exist") }).req);
      expect(res.finish).toBe("error");
      expect(res.error).toContain("working folder not found");
    }
    expect(readLog(log)).toEqual([]);
  });

  it("reads usage windows without running a model turn", async () => {
    const log = join(tempDir(), "log.jsonl");
    const [claude, codex] = createDrivers({
      env: { ...process.env, FAKE_LOG: log },
      claude: { launch: nodeLaunch("fake-claude.mjs") },
      codex: { launch: nodeLaunch("fake-codex.mjs") },
      acpDefaults: false,
    });
    drivers.push(claude!, codex!);
    expect(await claude!.usageWindows!()).toEqual([]);
    expect((await codex!.usageWindows!()).length).toBe(1);
    const methods = readLog(log).filter((e) => e.kind === "in").map((e) => e.msg.method);
    expect(methods).toContain("account/rateLimits/read");
    expect(methods).not.toContain("turn/start");
    expect(methods).not.toContain("thread/start");
  });
});

describe("finding CLIs on Windows", () => {
  it("resolves npm and pnpm cmd-shims to Node plus the script, never through cmd.exe", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "node_modules", "fake"), { recursive: true });
    copyFileSync(fixture("fake-claude.mjs"), join(dir, "node_modules", "fake", "cli.mjs"));
    writeFileSync(join(dir, "claude.cmd"), NPM_SHIM);
    const launch = locateCli("claude", { PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, "win32")!;
    expect(launch.args).toEqual([join(dir, "node_modules", "fake", "cli.mjs")]);
    expect(launch.command.toLowerCase()).toContain("node");

    const bin = join(dir, "bin");
    mkdirSync(join(dir, "lib", "fake"), { recursive: true });
    mkdirSync(bin);
    copyFileSync(fixture("fake-codex.mjs"), join(dir, "lib", "fake", "cli.mjs"));
    writeFileSync(join(bin, "codex.CMD"), PNPM_SHIM);
    expect(launchFromShim(join(bin, "codex.CMD"), {}, "win32")!.args).toEqual([join(dir, "lib", "fake", "cli.mjs")]);
  });

  it("prefers PATH order and PATHEXT, finds .exe directly, refuses unknown batch files", () => {
    const a = tempDir();
    const b = tempDir();
    writeFileSync(join(a, "tool.bat"), "@echo off\r\necho %1\r\n");
    writeFileSync(join(b, "tool.exe"), "");
    expect(locateCli("tool", { PATH: `${a};${b}`, PATHEXT: ".EXE;.BAT" }, "win32")).toEqual({ command: join(b, "tool.exe"), args: [] });
    expect(locateCli("tool", { PATH: a, PATHEXT: ".EXE;.BAT", USERPROFILE: a }, "win32")).toBeUndefined();
  });

  it.runIf(process.platform === "win32")("runs a real turn through a cmd-shim found on PATH", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "node_modules", "fake"), { recursive: true });
    copyFileSync(fixture("fake-claude.mjs"), join(dir, "node_modules", "fake", "cli.mjs"));
    writeFileSync(join(dir, "claude.cmd"), NPM_SHIM);
    const [claude] = createDrivers({ env: { ...process.env, PATH: `${dir};${process.env.PATH}` }, codex: false, acpDefaults: false });
    drivers.push(claude!);
    expect(await claude!.available()).toMatchObject({ ok: true, loggedIn: true });
    const r = request();
    expect((await claude!.run(r.req)).finish).toBe("stop");
    expect(r.text()).toBe("Hello world");
  });

  it("strips provider keys and TeamBot secrets from child environments", () => {
    const env = childEnv({ PATH: "p", OPENAI_API_KEY: "x", anthropic_api_key: "y", TEAMBOT_VAULT_KEY: "z", TEAMBOT_HOME: "h", GEMINI_API_KEY: "g" }, { keep: ["GEMINI_API_KEY"], set: { A: "1" } });
    expect(env).toEqual({ PATH: "p", TEAMBOT_HOME: "h", GEMINI_API_KEY: "g", A: "1" });
  });
});
