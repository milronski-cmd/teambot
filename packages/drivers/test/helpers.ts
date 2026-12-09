import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll } from "vitest";
import { AgentDefinition, nowIso, type DriverEvent, type McpServerConfig } from "@teambot/contracts";
import type { DriverRunRequest } from "../src/types.ts";

export const fixture = (name: string): string => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

export const nodeLaunch = (script: string) => ({ command: process.execPath, args: [fixture(script)] });

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A temp dir that is removed after the tests of the file that imports this module (each test file gets its own). */
export function tempDir(prefix = "tb-drivers-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
}

export function readLog(file: string): Record<string, any>[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

export const agent = AgentDefinition.parse({
  id: "agt_test1",
  slug: "tester",
  name: "Tester",
  role: "test agent",
  model: { primary: "cli:claude-code" },
  createdAt: nowIso(),
  updatedAt: nowIso(),
});

export const teambotMcp: McpServerConfig = {
  id: "teambot",
  label: "TeamBot",
  transport: { kind: "stdio", command: "node", args: ["teambot-mcp.js"], env: { TEAMBOT_MCP_TOKEN: "tok-123" } },
  enabled: true,
};

/** The same server as an HTTP entry, as McpHub.issueRunAccess returns it next to the stdio one. */
export const teambotHttp: McpServerConfig = {
  id: "teambot",
  label: "TeamBot",
  transport: { kind: "http", url: "http://127.0.0.1:4849/mcp", headers: { authorization: "Bearer tok-123" } },
  enabled: true,
};

export function request(over: Partial<DriverRunRequest> = {}) {
  const events: DriverEvent[] = [];
  const permissions: { toolId: string; input: Record<string, unknown>; description: string }[] = [];
  const req: DriverRunRequest = {
    agent,
    input: "hello",
    system: "You are a careful tester.",
    cwd: tmpdir(),
    mcpServers: [teambotMcp],
    onEvent: (e) => events.push(e),
    onPermission: async (p) => {
      permissions.push(p);
      return true;
    },
    ...over,
  };
  if (over.onEvent) {
    const tap = over.onEvent;
    req.onEvent = (e) => {
      events.push(e);
      tap(e);
    };
  }
  const text = () => events.filter((e) => e.type === "text").map((e) => (e as { delta: string }).delta).join("");
  const usageSum = () =>
    events.filter((e) => e.type === "usage").reduce(
      (acc, e) => {
        const u = (e as Extract<DriverEvent, { type: "usage" }>).usage;
        return {
          inputTokens: acc.inputTokens + u.inputTokens,
          outputTokens: acc.outputTokens + u.outputTokens,
          cachedInputTokens: acc.cachedInputTokens + u.cachedInputTokens,
          costUsd: acc.costUsd + u.costUsd,
        };
      },
      { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 },
    );
  return { req, events, permissions, text, usageSum };
}

/** Polls until check() holds; the deadline is generous because it only matters when the test fails. */
export async function waitUntil(check: () => boolean, timeoutMs = 20_000): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return check();
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
