import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ENGINE_PORT, ENGINE_TASK_NAME, SESSION_TOKEN_FILE, type EngineStartOptions, type EngineStartResult } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { runCli } from "../src/cli.ts";
import { attachFileLog, resolveEngineOptions, startEngineWith, type EngineExtras } from "../src/engine.ts";
import { createTranslator } from "../src/i18n.ts";
import { acquireLock, readLock } from "../src/lock.ts";
import {
  buildLauncherVbs,
  buildStartupLauncher,
  buildTaskXml,
  commandLine,
  currentUser,
  installService,
  isRegistered,
  launcherPath,
  quoteArg,
  quoteVbs,
  shouldFallBack,
  startupEntryPath,
  startupFolder,
  TASK_NAME,
  uninstallService,
  type ExecFn,
} from "../src/service-windows.ts";
import { wireServices } from "../src/wire.ts";
import { fakeFactories, type FakeWiring } from "./fake-factories.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tb-home-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const fromUtf16 = (b: Buffer) => b.subarray(2).toString("utf16le");

describe("single-instance lock", () => {
  it("refuses a second instance while the holder is alive and answers", async () => {
    const path = join(home, "engine.lock");
    const first = await acquireLock({ path, pid: 100, isAlive: () => true, probe: async () => true });
    expect(first.ok).toBe(true);
    const second = await acquireLock({ path, pid: 200, isAlive: () => true, probe: async () => true });
    expect(second).toMatchObject({ ok: false, holder: { pid: 100 } });
    if (first.ok) {
      first.lock.update({ port: 1234 });
      expect(readLock(path)).toMatchObject({ pid: 100, port: 1234 });
      first.lock.release();
    }
    expect(existsSync(path)).toBe(false);
  });

  it("takes over a lock left by a crashed process", async () => {
    const path = join(home, "engine.lock");
    writeFileSync(path, JSON.stringify({ pid: 999_999, startedAt: new Date().toISOString() }));
    const r = await acquireLock({ path, pid: 300, isAlive: () => false });
    expect(r.ok).toBe(true);
    expect(readLock(path)?.pid).toBe(300);
  });

  it("takes over when the pid was recycled by another program (old lock, no health answer)", async () => {
    const path = join(home, "engine.lock");
    writeFileSync(path, JSON.stringify({ pid: 4242, port: 1, startedAt: new Date(Date.now() - 3_600_000).toISOString() }));
    expect((await acquireLock({ path, pid: 400, isAlive: () => true, probe: async () => false })).ok).toBe(true);
  });

  it("trusts a young lock whose holder is still starting", async () => {
    const path = join(home, "engine.lock");
    writeFileSync(path, JSON.stringify({ pid: 4242, startedAt: new Date().toISOString() }));
    expect((await acquireLock({ path, pid: 500, isAlive: () => true, probe: async () => false })).ok).toBe(false);
  });

  it("never deletes a fresh lock that another starter took over while the stale holder was probed", async () => {
    const path = join(home, "engine.lock");
    writeFileSync(path, JSON.stringify({ pid: 4242, port: 1, startedAt: new Date(Date.now() - 3_600_000).toISOString() }));
    const probe = async () => {
      writeFileSync(path, JSON.stringify({ pid: 777, startedAt: new Date().toISOString() }));
      return false;
    };
    const r = await acquireLock({ path, pid: 800, isAlive: () => true, probe });
    expect(r).toMatchObject({ ok: false, holder: { pid: 777 } });
    expect(readLock(path)?.pid).toBe(777);
  });

  it("treats a corrupt lock file as stale", async () => {
    const path = join(home, "engine.lock");
    writeFileSync(path, "{not json");
    expect((await acquireLock({ path, pid: 600 })).ok).toBe(true);
  });
});

describe("Windows Scheduled Task", () => {
  it("quotes arguments like CreateProcess expects", () => {
    expect(quoteArg("plain")).toBe("plain");
    expect(quoteArg("C:\\Program Files\\nodejs\\node.exe")).toBe('"C:\\Program Files\\nodejs\\node.exe"');
    expect(quoteArg('say "hi"')).toBe('"say \\"hi\\""');
    expect(quoteArg("C:\\dir with space\\")).toBe('"C:\\dir with space\\\\"');
    expect(quoteArg("")).toBe('""');
    expect(commandLine(["a b", "c"])).toBe('"a b" c');
    expect(quoteVbs('x "y"')).toBe('"x ""y"""');
    expect(() => quoteVbs("a\nb")).toThrow();
  });

  it("task XML: per-user logon trigger, least privilege, interactive token, no time limit, restart on failure", () => {
    const xml = buildTaskXml({ launcherPath: "C:\\Users\\Jan de Vries\\.teambot\\service\\teambot-engine.vbs", user: "PC\\Jan & co" });
    expect(xml).toContain("<LogonTrigger>");
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(xml).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(xml).toContain("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>");
    expect(xml).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
    expect(xml).toContain("<RestartOnFailure>");
    expect(xml).toContain("<UserId>PC\\Jan &amp; co</UserId>");
    expect(xml.match(/<UserId>/g)).toHaveLength(2);
    expect(xml).toContain("<Command>wscript.exe</Command>");
    expect(xml).toContain("//B //Nologo &quot;C:\\Users\\Jan de Vries\\.teambot\\service\\teambot-engine.vbs&quot;");
  });

  it("launcher runs node hidden, waits for it, and does not restart on a configuration error", () => {
    const vbs = buildLauncherVbs({ nodePath: "C:\\Program Files\\nodejs\\node.exe", entry: "C:\\src\\main.ts", args: ["serve", "--service"], workingDir: "C:\\Users\\x\\.teambot", env: { TEAMBOT_HOME: "C:\\Users\\x\\.teambot" } });
    expect(vbs).toContain('env.Item("TEAMBOT_HOME") = "C:\\Users\\x\\.teambot"');
    expect(vbs).toContain('code = sh.Run("""C:\\Program Files\\nodejs\\node.exe"" C:\\src\\main.ts serve --service", 0, True)');
    expect(vbs).toContain("If code = 78 Then code = 0");
    expect(vbs.split("\r\n").length).toBeGreaterThan(5);
  });

  it("install writes UTF-16 files, deletes then creates the task, and cleans up the XML", async () => {
    const calls: string[][] = [];
    let xmlSeen = "";
    const exec: ExecFn = async (cmd, args) => {
      calls.push([cmd, ...args]);
      const i = args.indexOf("/XML");
      if (i >= 0) xmlSeen = fromUtf16(readFileSync(args[i + 1]!));
      return { code: 0, stdout: "", stderr: "" };
    };
    const res = await installService({ home, exec, user: "PC\\jan", launch: { nodePath: "node.exe", entry: "main.ts", args: ["serve"], workingDir: home, env: {} } });
    expect(res.ok).toBe(true);
    expect(calls.map((c) => c.slice(0, 2))).toEqual([["schtasks", "/Delete"], ["schtasks", "/Create"]]);
    expect(xmlSeen).toContain("LeastPrivilege");
    expect(readFileSync(launcherPath(home)).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xfe]));
    expect(fromUtf16(readFileSync(launcherPath(home)))).toContain("WScript.Quit code");
    expect(existsSync(join(home, "service", "teambot-engine.task.xml"))).toBe(false);
  });

  it("install reports a schtasks failure; uninstall removes task and launcher", async () => {
    const failing: ExecFn = async (_c, args) => (args[0] === "/Create" ? { code: 1, stdout: "", stderr: "ERROR: Access is denied." } : { code: 0, stdout: "", stderr: "" });
    const res = await installService({ home, exec: failing, launch: { nodePath: "n", entry: "e", args: [], workingDir: home, env: {} } });
    expect(res).toMatchObject({ ok: false, detail: "ERROR: Access is denied." });
    const ok: ExecFn = async (_c, args) => ({ code: args[0] === "/Query" ? 1 : 0, stdout: "", stderr: "" });
    expect((await uninstallService({ home, exec: ok })).ok).toBe(true);
    expect(existsSync(launcherPath(home))).toBe(false);
  });

  it("uses the contract's task name", () => {
    expect(TASK_NAME).toBe(ENGINE_TASK_NAME);
  });

  it("falls back on access denied (any language), timeouts and silent failures, not on other errors", () => {
    expect(shouldFallBack({ code: 1, stdout: "", stderr: "ERROR: Access is denied." })).toBe(true);
    expect(shouldFallBack({ code: 1, stdout: "", stderr: "FOUT: Toegang geweigerd." })).toBe(true);
    expect(shouldFallBack({ code: 124, stdout: "", stderr: "schtasks timed out" })).toBe(true);
    expect(shouldFallBack({ code: 1, stdout: "", stderr: "" })).toBe(true);
    expect(shouldFallBack({ code: 1, stdout: "", stderr: "ERROR: The task XML is malformed." })).toBe(false);
  });

  it("the Startup folder comes from the given environment only", () => {
    expect(startupFolder({ APPDATA: "A" })).toBe(join("A", "Microsoft", "Windows", "Start Menu", "Programs", "Startup"));
    expect(startupFolder({ USERPROFILE: "U" })).toBe(join("U", "AppData", "Roaming", "Microsoft", "Windows", "Start Menu", "Programs", "Startup"));
    expect(startupFolder({})).toBeUndefined();
  });

  it("when schtasks is denied, installs a Startup-folder entry instead; a later task install removes it", async () => {
    const startupDir = join(home, "Startup");
    const denied: ExecFn = async (_c, args) => (args[0] === "/Create" ? { code: 1, stdout: "", stderr: "ERROR: Access is denied." } : { code: args[0] === "/Query" ? 1 : 0, stdout: "", stderr: "" });
    const launch = { nodePath: "node.exe", entry: "main.ts", args: ["serve"], workingDir: home, env: {} };
    const res = await installService({ home, exec: denied, startupDir, launch });
    expect(res).toMatchObject({ ok: true, mode: "startup-folder", detail: startupEntryPath(startupDir) });
    expect(readdirSync(startupDir)).toEqual(["TeamBot Engine.vbs"]);
    const entry = fromUtf16(readFileSync(startupEntryPath(startupDir)));
    expect(entry).toContain(launcherPath(home));
    expect(entry).toContain("If Not fso.FileExists(target) Then WScript.Quit 0");
    expect(await isRegistered({ exec: denied, startupDir })).toBe(true);

    const ok: ExecFn = async () => ({ code: 0, stdout: "", stderr: "" });
    expect(await installService({ home, exec: ok, startupDir, launch })).toMatchObject({ ok: true, mode: "task" });
    expect(existsSync(startupEntryPath(startupDir))).toBe(false);

    await installService({ home, exec: denied, startupDir, launch });
    expect((await uninstallService({ home, exec: denied, startupDir })).ok).toBe(true);
    expect(existsSync(startupEntryPath(startupDir))).toBe(false);
  });

  it("does not fall back without a Startup folder or for other schtasks errors", async () => {
    const launch = { nodePath: "n", entry: "e", args: [], workingDir: home, env: {} };
    const malformed: ExecFn = async (_c, args) => (args[0] === "/Create" ? { code: 1, stdout: "", stderr: "ERROR: The task XML is malformed." } : { code: 0, stdout: "", stderr: "" });
    const startupDir = join(home, "Startup");
    expect(await installService({ home, exec: malformed, startupDir, launch })).toMatchObject({ ok: false });
    expect(existsSync(startupDir)).toBe(false);
  });

  it("the Startup chainer starts the hidden launcher without waiting", () => {
    const vbs = buildStartupLauncher("C:\\Users\\Jan\\.teambot\\service\\teambot-engine.vbs");
    expect(vbs).toContain('sh.Run "wscript.exe //B //Nologo C:\\Users\\Jan\\.teambot\\service\\teambot-engine.vbs", 0, False');
  });

  it("resolves DOMAIN\\user for the principal", () => {
    expect(currentUser({ USERNAME: "jan", USERDOMAIN: "PC" })).toBe("PC\\jan");
    expect(currentUser({ USERNAME: "jan" })).toBe("jan");
    expect(currentUser({})).toBeUndefined();
  });
});

describe("cli", () => {
  const t = createTranslator("en");
  const capture = () => {
    const lines: string[] = [];
    return { lines, out: (l: string) => lines.push(l), err: (l: string) => lines.push(`ERR ${l}`) };
  };

  it("service commands are Windows-only and installs with the engine entry and TEAMBOT_HOME", async () => {
    const c = capture();
    expect(await runCli({ argv: ["service", "install"], env: { TEAMBOT_HOME: home }, platform: "linux", t, ...c })).toBe(1);
    const calls: string[][] = [];
    const spawned: string[][] = [];
    const exec: ExecFn = async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { code: 0, stdout: "", stderr: "" };
    };
    const code = await runCli({ argv: ["service", "install", "--start"], env: { TEAMBOT_HOME: home, USERNAME: "jan", USERDOMAIN: "PC" }, platform: "win32", exec, t, ...c, fetch: (async () => { throw new Error("offline"); }) as typeof fetch, spawnDetached: (cmd, args) => spawned.push([cmd, ...args]) });
    expect(code).toBe(0);
    const vbs = fromUtf16(readFileSync(launcherPath(home)));
    expect(vbs).toContain(`env.Item("TEAMBOT_HOME") = "${home}"`);
    expect(vbs).toMatch(/main\.ts serve --service/);
    expect(spawned).toEqual([["wscript.exe", "//B", "//Nologo", launcherPath(home)]]);
    expect(c.lines.join("\n")).toContain("TeamBot now starts when you log in");
  });

  it("service install falls back to the Startup folder of the given environment when schtasks is denied", async () => {
    const c = capture();
    const appData = join(home, "AppData");
    const env = { TEAMBOT_HOME: home, APPDATA: appData };
    const denied: ExecFn = async (_c, args) => ({ code: args[0] === "/Delete" ? 0 : 1, stdout: "", stderr: args[0] === "/Create" ? "ERROR: Access is denied." : "" });
    expect(await runCli({ argv: ["service", "install"], env, platform: "win32", exec: denied, t, ...c })).toBe(0);
    const entry = startupEntryPath(startupFolder(env)!);
    expect(existsSync(entry)).toBe(true);
    expect(c.lines.join("\n")).toContain(entry);
    c.lines.length = 0;
    expect(await runCli({ argv: ["service", "status"], env, platform: "win32", exec: denied, t, ...c, fetch: (async () => { throw new Error("offline"); }) as typeof fetch })).toBe(0);
    expect(c.lines[0]).toBe("Start at logon: yes");
    expect(await runCli({ argv: ["service", "uninstall"], env, platform: "win32", exec: denied, t, ...c, fetch: (async () => { throw new Error("offline"); }) as typeof fetch })).toBe(0);
    expect(existsSync(entry)).toBe(false);
  });

  it("service start refuses when the service was never installed", async () => {
    const c = capture();
    const spawned: string[][] = [];
    const code = await runCli({ argv: ["service", "start"], env: { TEAMBOT_HOME: home }, platform: "win32", t, ...c, fetch: (async () => { throw new Error("offline"); }) as typeof fetch, spawnDetached: (cmd, args) => spawned.push([cmd, ...args]) });
    expect(code).toBe(1);
    expect(spawned).toEqual([]);
    expect(c.lines).toEqual(["ERR The background service is not installed. Install it with: teambot service install"]);
  });

  it("status reports registration and that nothing runs", async () => {
    const c = capture();
    const exec: ExecFn = async () => ({ code: 1, stdout: "", stderr: "not found" });
    expect(await runCli({ argv: ["service", "status"], env: { TEAMBOT_HOME: home }, platform: "win32", exec, t, ...c })).toBe(0);
    expect(c.lines).toEqual(["Start at logon: no", "Running now: no"]);
    expect(existsSync(join(home, "AppData"))).toBe(false);
  });

  it("serve: exits 0 when another instance runs, 78 when the port is taken", async () => {
    const c = capture();
    const already = async (): Promise<EngineStartResult> => ({ ok: false, reason: "already-running", port: 4848 });
    expect(await runCli({ argv: ["serve"], env: { TEAMBOT_HOME: home }, t, ...c, start: already })).toBe(0);
    expect(c.lines.at(-1)).toContain("4848");
    const taken = async (): Promise<EngineStartResult> => ({ ok: false, reason: "port-in-use", port: 4848 });
    expect(await runCli({ argv: ["serve"], env: { TEAMBOT_HOME: home }, t, ...c, start: taken })).toBe(78);
    expect(await runCli({ argv: ["serve", "--port", "abc"], env: { TEAMBOT_HOME: home }, t, ...c })).toBe(78);
  });

  it("serve: starts with the contract options, waits for a stop request and shuts down gracefully", async () => {
    const c = capture();
    let stopped = false;
    const seen: { opts: EngineStartOptions; extra?: EngineExtras }[] = [];
    const start = async (opts: EngineStartOptions, extra?: EngineExtras): Promise<EngineStartResult> => {
      seen.push({ opts, ...(extra ? { extra } : {}) });
      return { ok: true, engine: { url: "http://127.0.0.1:1", port: 1, stop: async () => void (stopped = true) } };
    };
    const env = { TEAMBOT_HOME: home };
    expect(await runCli({ argv: ["serve", "--port", "1"], env, t, ...c, start, waitForStop: (stop) => setTimeout(stop, 5) })).toBe(0);
    expect(stopped).toBe(true);
    expect(seen[0]!.opts).toMatchObject({ home, port: 1, fake: false, launchedBy: "cli" });
    expect(seen[0]!.extra?.env).toBe(env);
    expect(c.lines).toContain("TeamBot is listening on http://127.0.0.1:1");
    await runCli({ argv: ["serve", "--dev", "--fake"], env, t, ...c, start, waitForStop: (stop) => setTimeout(stop, 5) });
    expect(seen[1]!.opts).toMatchObject({ launchedBy: "dev", fake: true, port: DEFAULT_ENGINE_PORT });
  });

  it("serve: a shutdown over HTTP ends the process like a signal", async () => {
    const c = capture();
    const start = async (_o: EngineStartOptions, extra?: EngineExtras): Promise<EngineStartResult> => {
      setTimeout(() => extra?.onStopped?.(), 5);
      return { ok: true, engine: { url: "http://127.0.0.1:1", port: 1, stop: async () => {} } };
    };
    expect(await runCli({ argv: ["serve"], env: { TEAMBOT_HOME: home }, t, ...c, start, waitForStop: () => {} })).toBe(0);
  });

  it("unknown commands print usage and fail", async () => {
    const c = capture();
    expect(await runCli({ argv: ["fly"], env: { TEAMBOT_HOME: home }, t, ...c })).toBe(1);
    expect(c.lines[0]).toBe("ERR Unknown command: fly");
  });

  it("Dutch and English message files have the same keys", () => {
    const nl = JSON.parse(readFileSync(new URL("../i18n/nl.json", import.meta.url), "utf8")) as object;
    const en = JSON.parse(readFileSync(new URL("../i18n/en.json", import.meta.url), "utf8")) as object;
    expect(Object.keys(nl).sort()).toEqual(Object.keys(en).sort());
  });
});

describe("service log", () => {
  it("rotates engine.log while running instead of growing without bound", () => {
    const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error };
    const dir = join(home, "logs");
    try {
      attachFileLog(dir, 400);
      for (let i = 0; i < 40; i++) console.error(`line ${i} ${"x".repeat(40)}`);
    } finally {
      Object.assign(console, saved);
    }
    expect(statSync(join(dir, "engine.log")).size).toBeLessThanOrEqual(400);
    expect(statSync(join(dir, "engine.log.1")).size).toBeLessThanOrEqual(400);
    expect(readFileSync(join(dir, "engine.log"), "utf8")).toContain("line 39");
  });
});

describe("engine options", () => {
  it("resolves home, port, resources and web dist from options, then ENV, then defaults", () => {
    const d = resolveEngineOptions({}, {});
    expect(d).toMatchObject({ host: "127.0.0.1", port: DEFAULT_ENGINE_PORT });
    expect(d.home.endsWith(".teambot")).toBe(true);
    const env = { TEAMBOT_HOME: "H", TEAMBOT_PORT: "9100", TEAMBOT_RESOURCES_DIR: "R", TEAMBOT_WEB_DIST: "W" };
    expect(resolveEngineOptions({}, env)).toEqual({ home: "H", host: "127.0.0.1", port: 9100, resourcesDir: "R", webDistDir: "W" });
    expect(resolveEngineOptions({ home: "X", port: 0, host: "::1" }, env)).toMatchObject({ home: "X", port: 0, host: "::1" });
    expect(resolveEngineOptions({}, { TEAMBOT_PORT: "abc" }).port).toBe(DEFAULT_ENGINE_PORT);
  });
});

describe("engine on loopback", () => {
  const quiet = { env: {}, log: () => {} } satisfies EngineExtras;
  let fw: FakeWiring | undefined;
  afterEach(() => fw?.fakes.close());

  it("serves demo data with --fake, refuses a second start and stops gracefully with an open stream and an unused connection", async () => {
    const res = await startEngineWith({ home, port: 0, webDistDir: join(home, "no-web"), launchedBy: "cli", fake: true }, quiet);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const e = res.engine;
    try {
      const token = readFileSync(join(home, SESSION_TOKEN_FILE), "utf8");
      const auth = { authorization: `Bearer ${token}` };
      expect(await (await fetch(`${e.url}/api/v1/health`)).json()).toMatchObject({ ok: true });
      expect((await fetch(`${e.url}/api/v1/agents`, { headers: auth })).status).toBe(200);
      expect(readLock(join(home, "engine.lock"))).toMatchObject({ pid: process.pid, port: e.port });
      const second = await startEngineWith({ home, port: 0, launchedBy: "cli", fake: true }, quiet);
      expect(second).toEqual({ ok: false, reason: "already-running", port: e.port });
      const stream = await fetch(`${e.url}/api/v1/events?since=0`, { headers: auth });
      expect(stream.status).toBe(200);
      await stream.body!.getReader().read();
      // A client pool's spare connection that never sends a request (Node 24 keeps those out of closeIdleConnections).
      const spare = connect(e.port, "127.0.0.1");
      await new Promise((resolve) => spare.once("connect", resolve));
      const spareClosed = new Promise((resolve) => spare.once("close", resolve));
      const t0 = Date.now();
      await e.stop();
      expect(Date.now() - t0).toBeLessThan(2000);
      await spareClosed;
      expect(existsSync(join(home, "engine.lock"))).toBe(false);
    } finally {
      await e.stop();
    }
  });

  it("reports port-in-use before starting any service and releases the lock", async () => {
    const blocker: Server = createServer();
    await new Promise<void>((r) => blocker.listen({ host: "127.0.0.1", port: 0 }, () => r()));
    const port = (blocker.address() as AddressInfo).port;
    try {
      fw = fakeFactories();
      const res = await startEngineWith({ home, port, launchedBy: "cli" }, { ...quiet, factories: fw.factories, wire: { wakeTimer: false } });
      expect(res).toEqual({ ok: false, reason: "port-in-use", port });
      expect(fw.calls).toEqual([]);
      expect(existsSync(join(home, "engine.lock"))).toBe(false);
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });

  it("wires the platform packages into TEAMBOT_HOME, starts them before listening and stops them on stop()", async () => {
    fw = fakeFactories();
    const res = await startEngineWith({ home, port: 0, launchedBy: "cli", resourcesDir: join(home, "res") }, { ...quiet, factories: fw.factories, wire: { wakeTimer: false } });
    if (!res.ok) throw new Error(res.reason);
    const token = readFileSync(join(home, SESSION_TOKEN_FILE), "utf8");
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    expect(fw.calls.at(-1)).toBe("life:scheduler.start");
    expect(fw.deps.get("createAgentRegistry")).toMatchObject({ agentsDir: join(home, "agents"), promptsDir: join(home, "res", "prompts", "orchestrator") });
    const settings = (await (await fetch(`${res.engine.url}/api/v1/settings`, { headers: auth })).json()) as Record<string, unknown>;
    expect((await fetch(`${res.engine.url}/api/v1/settings`, { method: "PUT", headers: auth, body: JSON.stringify({ ...settings, locale: "en" }) })).status).toBe(200);
    expect((await fetch(`${res.engine.url}/api/v1/agents`, { headers: auth })).status).toBe(200);
    await res.engine.stop();
    expect(fw.calls).toContain("life:scheduler.stop");
    expect(existsSync(join(home, "teambot.db"))).toBe(true);
    const db = new Db(join(home, "teambot.db"));
    try {
      expect(wireServices({ db, home, resourcesDir: home, factories: fakeFactories().factories, wakeTimer: false, log: () => {} }).services.settings.get().locale).toBe("en");
    } finally {
      db.close();
    }
  });

  it("a failing critical start step fails the start and frees the lock for the next try", async () => {
    fw = fakeFactories({ failStart: "orchestrator.start" });
    await expect(startEngineWith({ home, port: 0, launchedBy: "cli" }, { ...quiet, factories: fw.factories, wire: { wakeTimer: false } })).rejects.toThrow("orchestrator.start broke");
    expect(fw.calls).toContain("life:scheduler.stop");
    expect(existsSync(join(home, "engine.lock"))).toBe(false);
    const again = await startEngineWith({ home, port: 0, launchedBy: "cli", fake: true }, quiet);
    expect(again.ok).toBe(true);
    if (again.ok) await again.engine.stop();
  });

  it("stops when the start signal aborts, and on POST /system/shutdown", async () => {
    const ac = new AbortController();
    const a = await startEngineWith({ home, port: 0, launchedBy: "cli", fake: true, signal: ac.signal }, quiet);
    expect(a.ok).toBe(true);
    ac.abort();
    await vi.waitFor(() => expect(existsSync(join(home, "engine.lock"))).toBe(false));

    const onStopped = vi.fn();
    const b = await startEngineWith({ home, port: 0, launchedBy: "cli", fake: true }, { ...quiet, onStopped });
    if (!b.ok) throw new Error(b.reason);
    const token = readFileSync(join(home, SESSION_TOKEN_FILE), "utf8");
    const res = await fetch(`${b.engine.url}/api/v1/system/shutdown`, { method: "POST", headers: { authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    await vi.waitFor(() => expect(onStopped).toHaveBeenCalledOnce());
    expect(existsSync(join(home, "engine.lock"))).toBe(false);
  });

  it("allows the Vite dev origin only when launched by dev", async () => {
    const preflight = (url: string) => fetch(`${url}/api/v1/agents`, { method: "OPTIONS", headers: { origin: "http://localhost:5173", "access-control-request-method": "GET" } });
    const cli = await startEngineWith({ home, port: 0, launchedBy: "cli", fake: true }, quiet);
    if (!cli.ok) throw new Error(cli.reason);
    expect((await preflight(cli.engine.url)).headers.get("access-control-allow-origin")).toBeNull();
    await cli.engine.stop();
    const dev = await startEngineWith({ home, port: 0, launchedBy: "dev", fake: true }, quiet);
    if (!dev.ok) throw new Error(dev.reason);
    expect((await preflight(dev.engine.url)).headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    await dev.engine.stop();
  });
});
