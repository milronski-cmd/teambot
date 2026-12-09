import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { secretlessEnv } from "../util/env.ts";

/** Milliseconds since the user's last mouse/keyboard input, measured on this PC; undefined when unknown. */
export interface IdleProbe {
  idleMs(): Promise<number | undefined>;
  close(): void;
}

export interface LineProbeOptions {
  /** First line the process prints once it is ready to answer. */
  readyLine?: string;
  startTimeoutMs?: number;
  queryTimeoutMs?: number;
  /** Stop the process after this long without questions; the next question starts it again. */
  idleCloseMs?: number;
  /** Failed starts in a row after which the probe gives up for `retryAfterMs`. */
  maxFailures?: number;
  retryAfterMs?: number;
  now?: () => number;
}

/**
 * A long-running helper process that answers one line per question line (an empty line in, a number out).
 * It is started once and kept, so the expensive part (compiling the Windows API binding) happens once.
 */
export function lineProbe(command: string, args: string[], o: LineProbeOptions = {}): IdleProbe {
  const now = o.now ?? Date.now;
  let child: ChildProcess | undefined;
  let ready: Promise<void> | undefined;
  let waiting: ((line: string | undefined) => void)[] = [];
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  let pausedUntil = 0;
  let closed = false;

  const stop = () => {
    const c = child;
    child = undefined;
    ready = undefined;
    for (const w of waiting) w(undefined);
    waiting = [];
    if (c && c.exitCode === null) {
      try {
        c.stdin?.end();
        c.kill();
      } catch {}
    }
  };

  const start = (): Promise<void> => {
    const c = spawn(command, args, { shell: false, windowsHide: true, stdio: ["pipe", "pipe", "ignore"], env: secretlessEnv() });
    child = c;
    const lines = createInterface({ input: c.stdout! });
    let started = false;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (started) return;
        stop();
        reject(new Error("idle probe did not start"));
      }, o.startTimeoutMs ?? 30_000);
      timer.unref?.();
      lines.on("line", (raw) => {
        const line = raw.trim();
        if (!started) {
          if (line !== (o.readyLine ?? "ready")) return;
          started = true;
          clearTimeout(timer);
          return resolve();
        }
        waiting.shift()?.(line);
      });
      const gone = () => {
        clearTimeout(timer);
        if (child === c) stop();
        if (!started) reject(new Error("idle probe exited"));
      };
      c.on("exit", gone);
      c.on("error", gone);
    });
  };

  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(stop, o.idleCloseMs ?? 5 * 60_000);
    idleTimer.unref?.();
  };

  return {
    async idleMs() {
      if (closed || pausedUntil > now()) return undefined;
      try {
        ready ??= start();
        await ready;
        failures = 0;
      } catch {
        ready = undefined;
        if (++failures >= (o.maxFailures ?? 3)) {
          failures = 0;
          pausedUntil = now() + (o.retryAfterMs ?? 10 * 60_000);
        }
        return undefined;
      }
      armIdle();
      const c = child;
      if (!c?.stdin) return undefined;
      const answer = new Promise<string | undefined>((resolve) => waiting.push(resolve));
      c.stdin.write("\n");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const line = await Promise.race([
        answer,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => {
            // A late answer would be read as the answer to the next question: start over instead.
            stop();
            resolve(undefined);
          }, o.queryTimeoutMs ?? 5000);
        }),
      ]);
      if (timer) clearTimeout(timer);
      const n = Number(line);
      return line !== undefined && line !== "" && Number.isFinite(n) && n >= 0 ? n : undefined;
    },
    close() {
      closed = true;
      if (idleTimer) clearTimeout(idleTimer);
      stop();
    },
  };
}

const PS_IDLE_LOOP = [
  "Add-Type -TypeDefinition @'",
  "using System; using System.Runtime.InteropServices;",
  "public static class TeamBotIdle {",
  "  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }",
  "  [DllImport(\"user32.dll\")] static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);",
  "  public static uint Ms() { var i = new LASTINPUTINFO(); i.cbSize = (uint)Marshal.SizeOf(i); GetLastInputInfo(ref i); return unchecked((uint)Environment.TickCount - i.dwTime); }",
  "}",
  "'@",
  "[Console]::Out.WriteLine('ready')",
  "while ($true) { $line = [Console]::In.ReadLine(); if ($null -eq $line) { break }; [Console]::Out.WriteLine([TeamBotIdle]::Ms()) }",
].join("\n");

/**
 * Windows GetLastInputInfo in one PowerShell process that compiles the binding once and then answers each
 * question. Only meaningful when the engine runs in the user's own Windows session (not session 0).
 */
export function windowsIdleProbe(o: Omit<LineProbeOptions, "readyLine"> = {}): IdleProbe {
  return lineProbe("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", PS_IDLE_LOOP], o);
}
