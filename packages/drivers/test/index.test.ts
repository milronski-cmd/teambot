import { afterEach, describe, expect, it } from "vitest";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ServiceError } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createDrivers, launchFromShim, locateCli } from "../src/index.ts";
import { childEnv } from "../src/proc.ts";
import { describeCall } from "../src/shared.ts";
import type { ExternalAgentDriver } from "../src/types.ts";
import { fixture, nodeLaunch, readLog, request, teambotHttp, teambotMcp, tempDir, waitUntil } from "./helpers.ts";

const drivers: ExternalAgentDriver[] = [];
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

  it("mounts exactly TeamBot's own server in every driver (OpenMausBot #1314), HTTP where possible, and drops any other", async () => {
    const log = join(tempDir(), "log.jsonl");
    const bus = new EventLog(Db.memory());
    const github = { id: "github", label: "GitHub", enabled: true, transport: { kind: "stdio" as const, command: "gh-mcp" } };
    const servers = [teambotMcp, teambotHttp, github];
    const all = createDrivers({
      env: { ...process.env, FAKE_LOG: log },
      bus,
      claude: { launch: nodeLaunch("fake-claude.mjs"), keepAliveMs: 0 },
      codex: { launch: nodeLaunch("fake-codex.mjs") },
      acpDefaults: false,
      acp: [{ name: "hermes", command: "hermes", launch: nodeLaunch("fake-acp.mjs"), args: ["acp"] }],
    });
    drivers.push(...all);
    for (const d of all) expect((await d.run(request({ mcpServers: servers }).req)).finish).toBe("stop");
    const entries = readLog(log);
    const spawn = entries.find((e) => e.kind === "spawn" && e.mcp)!;
    expect(spawn.mcp).toEqual({ teambot: { type: "http", url: "http://127.0.0.1:4849/mcp", headers: { authorization: "Bearer tok-123" } } });
    expect(spawn.argv[spawn.argv.indexOf("--allowedTools") + 1]).toBe("mcp__teambot");
    const codexConfig = entries.find((e) => e.kind === "in" && e.msg.method === "thread/start")!.msg.params.config as Record<string, unknown>;
    expect(Object.keys(codexConfig).every((k) => k.startsWith("mcp_servers.teambot."))).toBe(true);
    expect(codexConfig["mcp_servers.teambot.url"]).toBe("http://127.0.0.1:4849/mcp");
    const acp = entries.find((e) => e.kind === "in" && e.msg.method === "session/new")!.msg.params.mcpServers;
    expect(acp).toEqual([{ name: "teambot", command: "node", args: ["teambot-mcp.js"], env: [{ name: "TEAMBOT_MCP_TOKEN", value: "tok-123" }] }]);
    const warnings = bus.since(0).filter((e) => e.type === "system" && e.data.message.includes('"github"'));
    expect(warnings).toHaveLength(3);
  }, 15_000);

  it("mounts nothing when the run has no TeamBot server, so no CLI pre-approves a stranger's tools", async () => {
    const log = join(tempDir(), "log.jsonl");
    const all = createDrivers({
      env: { ...process.env, FAKE_LOG: log },
      claude: { launch: nodeLaunch("fake-claude.mjs") },
      codex: { launch: nodeLaunch("fake-codex.mjs") },
      acpDefaults: false,
      acp: [{ name: "fake", command: "fake", launch: nodeLaunch("fake-acp.mjs") }],
    });
    drivers.push(...all);
    const other = { ...teambotMcp, id: "notes" };
    for (const d of all) expect((await d.run(request({ mcpServers: [other] }).req)).finish).toBe("stop");
    const entries = readLog(log);
    const spawn = entries.find((e) => e.kind === "spawn" && e.mcp)!;
    expect(spawn.mcp).toEqual({});
    expect(spawn.argv).not.toContain("--allowedTools");
    expect(entries.find((e) => e.kind === "in" && e.msg.method === "thread/start")!.msg.params.config).toBeUndefined();
    expect(entries.find((e) => e.kind === "in" && e.msg.method === "session/new")!.msg.params.mcpServers).toEqual([]);
  }, 15_000);

  const fakes = () => ({
    claude: { launch: nodeLaunch("fake-claude.mjs") },
    codex: { launch: nodeLaunch("fake-codex.mjs") },
    acpDefaults: false,
    acp: [{ name: "fake", command: "fake", launch: nodeLaunch("fake-acp.mjs") }],
  });
  const only = (id: string, log?: string) => {
    const driver = createDrivers({ env: { ...process.env, ...(log ? { FAKE_LOG: log } : {}) }, ...fakes() }).find((d) => d.id === id)!;
    drivers.push(driver);
    return driver;
  };

  it.each(["cli:claude-code", "cli:codex", "acp:fake"])("%s runs one turn per session at a time: a second run on a running session is ServiceError 409", async (id) => {
    const d = only(id);
    const ac = new AbortController();
    let session = "";
    const first = d.run(request({ input: "[slow]", signal: ac.signal, onSession: (s) => { session = s; } }).req);
    expect(await waitUntil(() => session !== "")).toBe(true);
    const second = d.run(request({ resumeSessionId: session }).req);
    await expect(second).rejects.toBeInstanceOf(ServiceError);
    await expect(second).rejects.toMatchObject({ code: "session-busy", status: 409 });
    ac.abort();
    expect((await first).finish).toBe("stopped");
    expect((await d.run(request({ resumeSessionId: session }).req)).finish).toBe("stop");
  });

  it.each(["cli:claude-code", "cli:codex", "acp:fake"])("%s close() ends a running turn as stopped and refuses new runs", async (id) => {
    const d = only(id);
    let started = false;
    const run = d.run(request({ input: "[slow]", onEvent: (e) => { if (e.type === "text") started = true; } }).req);
    expect(await waitUntil(() => started)).toBe(true);
    await d.close();
    expect((await run).finish).toBe("stopped");
    expect(await d.run(request().req)).toMatchObject({ finish: "error", error: expect.stringContaining("closed") });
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

  it("keeps loopback (TeamBot's MCP server) out of a configured proxy", () => {
    expect(childEnv({ HTTPS_PROXY: "http://proxy:8080", no_proxy: "corp.local" }, {}, "linux")).toEqual({
      HTTPS_PROXY: "http://proxy:8080",
      NO_PROXY: "corp.local,127.0.0.1,localhost,::1",
      no_proxy: "corp.local,127.0.0.1,localhost,::1",
    });
    expect(childEnv({ https_proxy: "http://proxy:8080" }, {}, "win32")).toEqual({ https_proxy: "http://proxy:8080", NO_PROXY: "127.0.0.1,localhost,::1" });
    expect(childEnv({ PATH: "p" }, {}, "win32")).toEqual({ PATH: "p" });
  });
});

describe("describeCall: the CLI's words on an approval card", () => {
  it("names the command, path, URL or query, adds the CLI's reason, and never shows JSON", () => {
    expect(describeCall("shell", { command: ["npm", "test"], description: "run tests" })).toBe("npm test\nrun tests");
    expect(describeCall("web-search", { query: "isde subsidie 2027" })).toBe("isde subsidie 2027");
    expect(describeCall("search", { pattern: "TODO", path: "src" })).toBe("TODO");
    expect(describeCall("read", { path: "src/a.ts" })).toBe("src/a.ts");
    expect(describeCall("claude:Thing", { mode: "fast", limit: 3, nested: { a: 1 } })).toBe("mode: fast, limit: 3");
    expect(describeCall("claude:Thing", {})).toBe("claude:Thing");
  });
});
