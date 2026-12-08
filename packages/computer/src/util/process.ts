import { spawn } from "node:child_process";

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
}

export interface RunOptions {
  cwd?: string;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  input?: string;
}

/** Runs a program without a shell and without a console window (Windows), with a timeout and an output cap. */
export type CommandRunner = (command: string, args: string[], opts?: RunOptions) => Promise<RunResult>;

export const runCommand: CommandRunner = (command, args, opts = {}) =>
  new Promise((resolve) => {
    const max = opts.maxOutputBytes ?? 256 * 1024;
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let settled = false;
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      shell: false,
      windowsHide: true,
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const append = (which: "out" | "err", chunk: Buffer) => {
      const text = chunk.toString("utf8");
      const current = which === "out" ? stdout : stderr;
      if (current.length + text.length > max) {
        truncated = true;
        const room = Math.max(0, max - current.length);
        if (which === "out") stdout += text.slice(0, room);
        else stderr += text.slice(0, room);
        return;
      }
      if (which === "out") stdout += text;
      else stderr += text;
    };
    child.stdout?.on("data", (c: Buffer) => append("out", c));
    child.stderr?.on("data", (c: Buffer) => append("err", c));
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    const kill = () => {
      try {
        child.kill();
      } catch {}
    };
    const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs) : undefined;
    const onAbort = () => kill();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (code: number | null, err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr: err ? `${stderr}${err.message}` : stderr, timedOut, truncated });
    };
    child.on("error", (err) => finish(null, err));
    child.on("close", (code) => finish(code));
  });
