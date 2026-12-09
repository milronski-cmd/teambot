// Adapted from OpenMausBot electron/cua-linux-runtime.cjs (Apache-2.0, Copyright Milind Soni and OpenMausBot contributors)
// How the private cua-driver daemon is spawned (stdin kept open for parent liveness, no shell, hidden window).
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "@teambot/store";
import { secretlessEnv } from "../util/env.ts";
import { sleep } from "../util/sync.ts";
import { cuaMcpCommand, cuaServeCommand, cuaSocketPath } from "./cua.ts";
import { StdioMcpClient, type McpTool, type McpToolResult } from "./mcp-client.ts";

/** The user's own desktop, driven through cua-driver. */
export interface HostDriver {
  listTools(): Promise<McpTool[]>;
  callTool(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<McpToolResult>;
  /** False once the driver process is gone; the service then starts a new one. */
  alive?(): boolean;
  close(): void;
}

export type HostDriverFactory = () => Promise<HostDriver>;

/** Starts a private cua-driver daemon plus its MCP proxy. */
export function cuaHostDriverFactory(binary: string, opts: { startupMs?: number } = {}): HostDriverFactory {
  return async () => {
    const runtimeDir = mkdtempSync(join(tmpdir(), "teambot-cua-"));
    const socket = cuaSocketPath();
    const serve = cuaServeCommand(binary, socket, join(runtimeDir, "driver.pid"));
    const daemon: ChildProcess = spawn(serve.command, serve.args, {
      env: secretlessEnv(serve.env),
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "ignore", "pipe"],
    });
    daemon.stderr?.resume();
    let daemonExit: string | undefined;
    daemon.on("exit", (code) => { daemonExit = `cua-driver daemon exited (code ${code ?? "none"})`; });
    daemon.on("error", (err) => { daemonExit = `cua-driver daemon could not start: ${err.message}`; });
    const cleanup = () => {
      try {
        daemon.stdin?.end();
        daemon.kill();
      } catch {}
      removeTree(runtimeDir);
    };
    const mcp = cuaMcpCommand(binary, socket);
    const until = Date.now() + (opts.startupMs ?? (process.platform === "win32" ? 45_000 : 20_000));
    let lastErr: unknown;
    while (Date.now() < until) {
      if (daemonExit) break;
      const client = new StdioMcpClient("cua-driver");
      try {
        await client.start(mcp.command, mcp.args, mcp.env, Math.max(1000, until - Date.now()));
        return {
          listTools: () => client.listTools(),
          callTool: (name, args, signal) => client.callTool(name, args, signal),
          alive: () => client.alive && daemonExit === undefined,
          close: () => {
            client.close();
            cleanup();
          },
        };
      } catch (err) {
        lastErr = err;
        client.close();
        await sleep(500);
      }
    }
    cleanup();
    throw new Error(daemonExit ?? `cua-driver did not start: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
  };
}
