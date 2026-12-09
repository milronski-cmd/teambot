import { spawn } from "node:child_process";
import { WAKE_TASK_NAME } from "@teambot/contracts";

/** Keeps at most one OS wake timer: the next moment a routine with wakePc is due. */
export interface WakeTimer {
  /** Replaces the timer so the PC wakes at `at`. */
  set(at: Date): Promise<void>;
  clear(): Promise<void>;
}

export type PowerShellRunner = (script: string) => Promise<{ code: number; stderr: string }>;

const POWERSHELL_TIMEOUT_MS = 60_000;

const TASK_NAME = /^[A-Za-z0-9 _.\\-]{1,200}$/;

const psQuote = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** The PowerShell that registers (or replaces) a WakeToRun scheduled task. Exported for tests. */
export function wakeTaskScript(taskName: string, at: Date): string {
  if (!TASK_NAME.test(taskName)) throw new Error(`invalid scheduled task name: ${taskName}`);
  if (Number.isNaN(at.getTime())) throw new Error("invalid wake time");
  const { path, name } = splitTaskName(taskName);
  return [
    "$ErrorActionPreference = 'Stop'",
    `$at = ([DateTimeOffset]::Parse(${psQuote(at.toISOString())})).LocalDateTime`,
    "$action = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0'",
    "$trigger = New-ScheduledTaskTrigger -Once -At $at",
    "$settings = New-ScheduledTaskSettingsSet -WakeToRun -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 1)",
    `Register-ScheduledTask -TaskPath ${psQuote(path)} -TaskName ${psQuote(name)} -Action $action -Trigger $trigger -Settings $settings -Description 'Wakes the PC for a TeamBot routine.' -Force | Out-Null`,
  ].join("; ");
}

/**
 * Removes the wake task if there is one. Nothing to remove is success: Unregister-ScheduledTask with
 * -ErrorAction SilentlyContinue still makes powershell.exe exit 1 for a missing task, which failed every start.
 */
export function clearTaskScript(taskName: string): string {
  if (!TASK_NAME.test(taskName)) throw new Error(`invalid scheduled task name: ${taskName}`);
  const { path, name } = splitTaskName(taskName);
  const where = `-TaskPath ${psQuote(path)} -TaskName ${psQuote(name)}`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$task = Get-ScheduledTask ${where} -ErrorAction SilentlyContinue`,
    `if ($task) { Unregister-ScheduledTask ${where} -Confirm:$false }`,
    "exit 0",
  ].join("; ");
}

function splitTaskName(taskName: string): { path: string; name: string } {
  const parts = taskName.split("\\").filter(Boolean);
  const name = parts.pop() ?? "Wake";
  return { path: `\\${parts.length ? `${parts.join("\\")}\\` : ""}`, name };
}

export const runPowerShell: PowerShellRunner = (script) =>
  new Promise((resolve) => {
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script], {
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    const timer = setTimeout(() => {
      stderr += `timed out after ${POWERSHELL_TIMEOUT_MS} ms`;
      child.kill();
    }, POWERSHELL_TIMEOUT_MS);
    timer.unref();
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stderr: String(err) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stderr });
    });
  });

/**
 * Windows wake timer through a Scheduled Task with WakeToRun. Waking also needs "Allow wake timers" enabled in the
 * power plan; the task itself does nothing, the TeamBot service runs the routine once the PC is awake.
 */
export function createWindowsWakeTimer(opts: { taskName?: string; run?: PowerShellRunner } = {}): WakeTimer {
  const taskName = opts.taskName ?? WAKE_TASK_NAME;
  const run = opts.run ?? runPowerShell;
  const exec = async (script: string) => {
    const res = await run(script);
    if (res.code !== 0) throw new Error(`wake timer: powershell exited ${res.code}: ${res.stderr.trim().slice(0, 500)}`);
  };
  return {
    set: (at) => exec(wakeTaskScript(taskName, at)),
    clear: () => exec(clearTaskScript(taskName)),
  };
}

/** Records what would be scheduled; creates nothing. For tests and non-Windows hosts. */
export function createDryRunWakeTimer(): WakeTimer & { current: Date | undefined; calls: { op: "set" | "clear"; at?: string }[] } {
  const t = {
    current: undefined as Date | undefined,
    calls: [] as { op: "set" | "clear"; at?: string }[],
    async set(at: Date) {
      t.current = at;
      t.calls.push({ op: "set", at: at.toISOString() });
    },
    async clear() {
      t.current = undefined;
      t.calls.push({ op: "clear" });
    },
  };
  return t;
}
