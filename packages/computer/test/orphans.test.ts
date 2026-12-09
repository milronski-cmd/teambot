import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, it } from "vitest";
import {
  freeProfile,
  parsePsList,
  parseWindowsProcessList,
  profileInUse,
  systemProcessControl,
  userDataDirOf,
  type ProcessControl,
  type ProcessInfo,
} from "../src/browser/orphans.ts";

describe("leftover browser processes", () => {
  it("reads the process lists of Windows and ps", () => {
    expect(parseWindowsProcessList('{"ProcessId":12,"CommandLine":"chrome.exe --user-data-dir=C:\\\\p"}')).toEqual([{ pid: 12, commandLine: "chrome.exe --user-data-dir=C:\\p" }]);
    expect(parseWindowsProcessList('[{"ProcessId":1,"CommandLine":"a"},{"ProcessId":2,"CommandLine":null}]')).toEqual([{ pid: 1, commandLine: "a" }]);
    expect(parseWindowsProcessList("")).toEqual([]);
    expect(parseWindowsProcessList("not json")).toEqual([]);
    expect(parsePsList("  7 /opt/chrome --user-data-dir=/home/u/p --type=gpu\n  8 bash\n")).toEqual([{ pid: 7, commandLine: "/opt/chrome --user-data-dir=/home/u/p --type=gpu" }]);
  });

  it("finds the profile in quoted and unquoted command lines", () => {
    expect(userDataDirOf('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --user-data-dir="C:\\Users\\a b\\p" --flag')).toBe("C:\\Users\\a b\\p");
    expect(userDataDirOf("chrome --user-data-dir=/tmp/p --x")).toBe("/tmp/p");
    expect(userDataDirOf("chrome --no-sandbox")).toBeUndefined();
  });

  it("ends only processes on exactly this profile, and only when the profile is locked", async () => {
    const killed: number[] = [];
    let locked = true;
    const list: ProcessInfo[] = [
      { pid: 10, commandLine: '"chrome.exe" --user-data-dir="C:\\Home\\Computers\\agt_1\\Profile\\" --type=renderer' },
      { pid: 11, commandLine: "chrome.exe --user-data-dir=c:\\home\\computers\\agt_1\\profile" },
      { pid: 12, commandLine: "chrome.exe --user-data-dir=C:\\Home\\Computers\\agt_10\\Profile" },
      { pid: 13, commandLine: "chrome.exe --user-data-dir=C:\\Users\\me\\AppData\\Local\\Google\\Chrome\\User Data" },
      { pid: process.pid, commandLine: "node --user-data-dir=C:\\Home\\Computers\\agt_1\\Profile" },
    ];
    const pc: ProcessControl = {
      list: async () => list,
      killTree: async (pid) => {
        killed.push(pid);
        locked = false;
      },
    };
    const dir = "C:\\Home\\Computers\\agt_1\\Profile";
    expect(await freeProfile(dir, pc, { platform: "win32", inUse: () => locked })).toEqual([10, 11]);
    expect(killed).toEqual([10, 11]);
    expect(await freeProfile(dir, pc, { platform: "win32", inUse: () => false })).toEqual([]);
    expect(killed).toEqual([10, 11]);
  });

  it("removes a stale Windows lock file and leaves a free profile alone", () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-orphan-"));
    try {
      expect(profileInUse(dir, "win32")).toBe(false);
      writeFileSync(join(dir, "lockfile"), "");
      expect(profileInUse(dir, "win32")).toBe(false);
      expect(existsSync(join(dir, "lockfile"))).toBe(false);
      expect(profileInUse(dir, "linux")).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "win32")("really ends a process that holds the profile lock on Windows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-orphan-"));
    const lock = join(dir, "lockfile").replace(/'/g, "''");
    const script = `$f = [System.IO.File]::Open('${lock}', 'OpenOrCreate', 'ReadWrite', 'None'); 'ready'; Start-Sleep 120 # --user-data-dir=${dir}`;
    const holder = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((ready, fail) => {
        createInterface({ input: holder.stdout! }).on("line", (l) => { if (l.trim() === "ready") ready(); });
        holder.on("exit", () => fail(new Error("lock holder exited")));
      });
      expect(profileInUse(dir)).toBe(true);
      const ended = await freeProfile(dir, systemProcessControl(), { waitMs: 10_000 });
      expect(ended).toContain(holder.pid);
      expect(profileInUse(dir)).toBe(false);
    } finally {
      holder.kill();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 60_000);
});
