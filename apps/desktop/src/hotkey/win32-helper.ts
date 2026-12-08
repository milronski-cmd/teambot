import type { ChildProcess, SpawnOptions } from "node:child_process";
import { silentLog, type Log } from "../log.ts";
import type { Win32Binding } from "./parse.ts";

export type SpawnFn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface Win32HotkeyDeps {
  spawn: SpawnFn;
  /** resources/win-hotkey.ps1 */
  scriptPath: string;
  parentPid: number;
  bindings: Win32Binding[];
  onHotkey: () => void;
  /** The helper exited after a successful start without stop(): the hotkey no longer works. */
  onExit?: (reason: string) => void;
  log?: Log;
  readyTimeoutMs?: number;
  powershell?: string;
}

export type Win32HotkeyResult = { ok: true; registered: number } | { ok: false; reason: string; taken?: boolean };

const ERROR_HOTKEY_ALREADY_REGISTERED = 1409;

export interface Win32HotkeyHelper {
  start(): Promise<Win32HotkeyResult>;
  stop(): void;
}

/** Line protocol of win-hotkey.ps1: "registered <id>", "failed <id> <code>", "ready", "hotkey <id>". */
export function parseHelperLine(line: string): { kind: "registered" | "hotkey"; id: number } | { kind: "failed"; id: number; code: number } | { kind: "ready" } | undefined {
  const parts = line.trim().split(/\s+/);
  const id = Number(parts[1]);
  if (parts[0] === "ready") return { kind: "ready" };
  if ((parts[0] === "registered" || parts[0] === "hotkey") && Number.isInteger(id)) return { kind: parts[0], id };
  if (parts[0] === "failed" && Number.isInteger(id)) return { kind: "failed", id, code: Number(parts[2] ?? 0) };
  return undefined;
}

/** Runs win-hotkey.ps1 (RegisterHotKey + message loop) as a hidden child; it exits on its own with the shell. */
export function createWin32HotkeyHelper(deps: Win32HotkeyDeps): Win32HotkeyHelper {
  const log = deps.log ?? silentLog;
  let child: ChildProcess | undefined;
  let stopped = false;

  return {
    start() {
      stopped = false;
      return new Promise<Win32HotkeyResult>((resolve) => {
        let settled = false;
        let registered = 0;
        const failures: number[] = [];
        const settle = (r: Win32HotkeyResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(r);
        };
        const bindings = deps.bindings.map((b) => `${b.mods}:${b.vk}`).join(",");
        const proc = deps.spawn(deps.powershell ?? "powershell.exe", [
          "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", deps.scriptPath,
          "-ParentPid", String(deps.parentPid), "-Bindings", bindings,
        ], { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
        child = proc;
        const timer = setTimeout(() => {
          settle({ ok: false, reason: "helper did not start in time" });
          proc.kill();
        }, deps.readyTimeoutMs ?? 20_000);
        let buffer = "";
        proc.stdout?.setEncoding("utf8");
        proc.stdout?.on("data", (chunk: string) => {
          buffer += chunk;
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            const m = parseHelperLine(line);
            if (!m) continue;
            if (m.kind === "registered") registered++;
            else if (m.kind === "failed") failures.push(m.code);
            else if (m.kind === "hotkey") {
              if (!stopped) deps.onHotkey();
            } else if (m.kind === "ready") {
              if (registered > 0) settle({ ok: true, registered });
              else {
                const taken = failures.includes(ERROR_HOTKEY_ALREADY_REGISTERED);
                settle(taken ? { ok: false, reason: "already in use by another program", taken } : { ok: false, reason: `RegisterHotKey failed (${failures.join(", ") || "unknown"})` });
                proc.kill();
              }
            }
          }
        });
        let stderr = "";
        proc.stderr?.setEncoding("utf8");
        proc.stderr?.on("data", (chunk: string) => {
          stderr = (stderr + chunk).slice(-2_000);
        });
        proc.on("error", (err) => settle({ ok: false, reason: `cannot run PowerShell: ${err.message}` }));
        proc.on("exit", (code) => {
          if (child === proc) child = undefined;
          if (!settled) settle({ ok: false, reason: `helper exited (${code})${stderr ? `: ${stderr.trim().split(/\r?\n/)[0]}` : ""}` });
          else if (!stopped) {
            log.warn(`stop hotkey helper exited (${code})`);
            deps.onExit?.(`helper exited (${code})`);
          }
        });
      });
    },
    stop() {
      stopped = true;
      child?.kill();
      child = undefined;
    },
  };
}
