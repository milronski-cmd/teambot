import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCli } from "../src/cli.ts";
import { attachFileLog, startEngine, type EngineDeps, type StartResult } from "../src/engine.ts";
import { createTranslator } from "../src/i18n.ts";
import { acquireLock, readLock } from "../src/lock.ts";
import { buildLauncherVbs, buildTaskXml, commandLine, currentUser, installService, launcherPath, quoteArg, quoteVbs, uninstallService, type ExecFn } from "../src/service-windows.ts";
import { wireServices } from "../src/wire.ts";
import { Db } from "@teambot/store";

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
  });

  it("serve: exits 0 when another instance runs, 78 when the port is taken", async () => {
    const c = capture();
    const already = async (): Promise<StartResult> => ({ ok: false, reason: "already-running", holder: { pid: 7, port: 18420, startedAt: "" } });
    expect(await runCli({ argv: ["serve"], env: { TEAMBOT_HOME: home }, t, ...c, start: already })).toBe(0);
    const taken = async (): Promise<StartResult> => ({ ok: false, reason: "port-in-use", port: 18420 });
    expect(await runCli({ argv: ["serve"], env: { TEAMBOT_HOME: home }, t, ...c, start: taken })).toBe(78);
    expect(await runCli({ argv: ["serve", "--port", "abc"], env: { TEAMBOT_HOME: home }, t, ...c })).toBe(78);
  });

  it("serve: starts, waits for a stop request and shuts down gracefully", async () => {
    const c = capture();
    let stopped = false;
    let seen: EngineDeps | undefined;
    const start = async (d: EngineDeps): Promise<StartResult> => {
      seen = d;
      return { ok: true, engine: { url: "http://127.0.0.1:1", port: 1, pending: ["memory"], stop: async () => void (stopped = true) } };
    };
    const code = await runCli({ argv: ["serve", "--port", "1"], env: { TEAMBOT_HOME: home }, t, ...c, start, waitForStop: (stop) => setTimeout(stop, 5) });
    expect(code).toBe(0);
    expect(stopped).toBe(true);
    expect(seen).toMatchObject({ home, port: 1, hostname: "127.0.0.1", fake: false });
    expect(c.lines).toContain("Not wired yet (answer 503 until integration): memory");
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

describe("engine on loopback", () => {
  it("serves the real server-owned services from TEAMBOT_HOME, refuses a second start and stops gracefully with an open stream", async () => {
    const res = await startEngine({ home, port: 0, webDistDir: join(home, "no-web"), log: () => {} });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const e = res.engine;
    try {
      expect(e.pending).toContain("orchestrator");
      const token = readFileSync(join(home, "session-token"), "utf8");
      const auth = { authorization: `Bearer ${token}` };
      expect(await (await fetch(`${e.url}/api/v1/health`)).json()).toMatchObject({ ok: true });
      expect((await fetch(`${e.url}/api/v1/settings`, { headers: auth })).status).toBe(200);
      expect((await fetch(`${e.url}/api/v1/agents`, { headers: auth })).status).toBe(503);
      const second = await startEngine({ home, port: 0, log: () => {} });
      expect(second).toMatchObject({ ok: false, reason: "already-running" });
      const stream = await fetch(`${e.url}/api/v1/events?since=0`, { headers: auth });
      expect(stream.status).toBe(200);
      const reader = stream.body!.getReader();
      await reader.read();
      const t0 = Date.now();
      await e.stop();
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(existsSync(join(home, "engine.lock"))).toBe(false);
    } finally {
      await e.stop();
    }
  });

  it("wireServices persists settings in the database and lists every pending factory", () => {
    const db = new Db(join(home, "teambot.db"));
    try {
      const w = wireServices({ db, templatesDir: join(home, "none") });
      w.services.settings!.save({ ...w.services.settings!.get(), locale: "en" });
      expect(wireServices({ db, templatesDir: "" }).services.settings!.get().locale).toBe("en");
      expect(w.pending).toEqual(expect.arrayContaining(["models", "orchestrator", "memory", "gateway", "drafter"]));
      expect(w.pending).not.toContain("settings");
    } finally {
      db.close();
    }
  });
});
