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

/** After a kill, stop waiting for the pipes this long (a grandchild may still hold them open). */
const KILL_GRACE_MS = 5000;

export const runCommand: CommandRunner = (command, args, opts = {}) =>
  new Promise((resolve) => {
    const max = opts.maxOutputBytes ?? 256 * 1024;
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let killed = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(command, args, {
      cwd: opts.cwd,
      env: opts.env ? { ...process.env, ...opts.env } : process.env,
      shell: false,
      windowsHide: true,
      stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    const append = (which: "out" | "err", text: string) => {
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
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (c: string) => append("out", c));
    child.stderr?.on("data", (c: string) => append("err", c));
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    const finish = (code: number | null, err?: Error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (grace) clearTimeout(grace);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout, stderr: err ? `${stderr}${err.message}` : stderr, timedOut, truncated });
    };
    const kill = () => {
      if (killed || settled) return;
      killed = true;
      const direct = () => {
        try {
          child.kill();
        } catch {}
      };
      // On Windows child.kill() ends only the shell; the commands it started would live on and keep
      // the pipes (and this call) open. taskkill /T ends the whole tree.
      if (process.platform === "win32" && child.pid !== undefined) {
        try {
          const tk = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
          tk.on("error", direct);
          tk.on("exit", direct);
        } catch {
          direct();
        }
      } else {
        direct();
      }
      grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null);
      }, KILL_GRACE_MS);
      grace.unref?.();
    };
    const timer = opts.timeoutMs ? setTimeout(() => { timedOut = true; kill(); }, opts.timeoutMs) : undefined;
    const onAbort = () => kill();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) kill();
    child.on("error", (err) => finish(null, err));
    child.on("close", (code) => finish(code));
  });
