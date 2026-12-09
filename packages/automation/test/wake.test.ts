import { describe, expect, it } from "vitest";
import { WAKE_TASK_NAME } from "@teambot/contracts";
import { clearTaskScript, createWindowsWakeTimer, wakeTaskScript } from "../src/index.ts";

describe("Windows wake timer (never touches the real Task Scheduler in tests)", () => {
  it("builds a WakeToRun scheduled task script", () => {
    const s = wakeTaskScript("TeamBot\\Wake", new Date("2026-12-09T04:28:00.000Z"));
    expect(s).toContain("-WakeToRun");
    expect(s).toContain("Register-ScheduledTask -TaskPath '\\TeamBot\\' -TaskName 'Wake'");
    expect(s).toContain("[DateTimeOffset]::Parse('2026-12-09T04:28:00.000Z')");
    expect(s).toContain("-Force");
  });

  it("clears only a task that exists and treats nothing to clear as success", () => {
    const s = clearTaskScript("TeamBot\\Wake");
    expect(s).toContain("$task = Get-ScheduledTask -TaskPath '\\TeamBot\\' -TaskName 'Wake' -ErrorAction SilentlyContinue");
    expect(s).toContain("if ($task) { Unregister-ScheduledTask -TaskPath '\\TeamBot\\' -TaskName 'Wake' -Confirm:$false }");
    expect(s.indexOf("$ErrorActionPreference = 'Stop'")).toBe(0);
    expect(s.endsWith("exit 0")).toBe(true);
  });

  it("refuses task names that could inject PowerShell", () => {
    expect(() => wakeTaskScript("x'; Remove-Item C:\\ -Recurse; '", new Date())).toThrow();
    expect(() => clearTaskScript("a$b")).toThrow();
  });

  it("runs through the injected PowerShell runner and reports failures", async () => {
    const scripts: string[] = [];
    const timer = createWindowsWakeTimer({ run: async (s) => (scripts.push(s), { code: 0, stderr: "" }) });
    await timer.set(new Date("2026-12-10T04:28:00.000Z"));
    await timer.clear();
    expect(scripts[0]).toContain("Register-ScheduledTask");
    expect(scripts[1]).toContain("Unregister-ScheduledTask");

    const failing = createWindowsWakeTimer({ run: async () => ({ code: 1, stderr: "Access is denied." }) });
    await expect(failing.set(new Date())).rejects.toThrow(/Access is denied/);
  });

  it("uses the contract's task name (WAKE_TASK_NAME) by default", async () => {
    const scripts: string[] = [];
    const timer = createWindowsWakeTimer({ run: async (s) => (scripts.push(s), { code: 0, stderr: "" }) });
    await timer.set(new Date("2026-12-10T04:28:00.000Z"));
    await timer.clear();
    expect(WAKE_TASK_NAME).toBe("\\TeamBot\\Wake");
    expect(scripts[0]).toContain("Register-ScheduledTask -TaskPath '\\TeamBot\\' -TaskName 'Wake'");
    expect(scripts[1]).toContain("Unregister-ScheduledTask -TaskPath '\\TeamBot\\' -TaskName 'Wake'");
  });
});
