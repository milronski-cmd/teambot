import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

/** How long a server gets to exit on its own after stdin closes, before its process tree is killed. */
const GRACE_MS = 1_500;
/** taskkill itself takes about two seconds on a normal PC. */
const TASKKILL_TIMEOUT_MS = 10_000;

/**
 * Stdio transport that stops a server as a whole process tree on Windows. Servers started through a cmd shim
 * (npx, uvx) run as a child of cmd.exe; the SDK only kills the shim, and once the shim is gone its children can no
 * longer be found, so the real server keeps running. Here the tree is killed while the shim is still alive, and
 * only then does the SDK close the (by then finished) process.
 */
export class TreeStdioTransport extends StdioClientTransport {
  override async close(): Promise<void> {
    const child = (this as unknown as { _process?: ChildProcess })._process;
    const pid = this.pid;
    if (process.platform === "win32" && child && pid && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<true>((resolve) => child.once("exit", () => resolve(true)));
      try {
        child.stdin?.end();
      } catch {
        // Already closed.
      }
      const gone = await Promise.race([exited, delay(GRACE_MS).then(() => false)]);
      if (!gone && child.exitCode === null && child.signalCode === null) {
        await killTree(pid);
        await Promise.race([exited, delay(GRACE_MS)]);
      }
    }
    await super.close();
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** taskkill /T /F: the process and every descendant. */
export function killTree(pid: number): Promise<void> {
  const exe = join(process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows", "System32", "taskkill.exe");
  return new Promise((resolve) => {
    const child = spawn(exe, ["/PID", String(pid), "/T", "/F"], { shell: false, windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => {
      child.kill();
      resolve();
    }, TASKKILL_TIMEOUT_MS);
    timer.unref();
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once("exit", done);
    child.once("error", done);
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms).unref());
}
