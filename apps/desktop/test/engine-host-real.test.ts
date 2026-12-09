import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SESSION_TOKEN_FILE } from "@teambot/contracts";
import { afterAll, describe, expect, test, vi } from "vitest";
import { runEngineHost, type HostToShell } from "../src/engine/host.ts";

const home = mkdtempSync(join(tmpdir(), "tb5-desktop-host-"));
afterAll(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

describe("engine host with the real @teambot/server (what the utilityProcess runs)", () => {
  test("starts the real engine from the shell's environment and stops it on engine.stop", async () => {
    const sent: HostToShell[] = [];
    let onMessage: (e: { data: unknown }) => void = () => {};
    const exit = vi.fn();
    await runEngineHost({
      port: { postMessage: (m) => sent.push(m as HostToShell), on: (_e, l) => (onMessage = l) },
      env: { TEAMBOT_HOME: home, TEAMBOT_PORT: "0", TEAMBOT_WEB_DIST: join(home, "no-web") },
      importModule: (spec) => import(spec) as Promise<Record<string, unknown>>,
      exit,
      stopTimeoutMs: 30_000,
    });
    const started = sent.find((m) => m.type === "engine.started");
    expect(started, JSON.stringify(sent)).toBeDefined();
    if (started?.type !== "engine.started") return;

    const token = readFileSync(join(home, SESSION_TOKEN_FILE), "utf8").trim();
    const health = (await (await fetch(`${started.url}/api/v1/health`)).json()) as { ok: boolean };
    expect(health.ok).toBe(true);
    const agents = (await (await fetch(`${started.url}/api/v1/agents`, { headers: { authorization: `Bearer ${token}` } })).json()) as { agent: { slug: string } }[];
    expect(agents.map((a) => a.agent.slug)).toEqual(["chief-of-staff"]);

    onMessage({ data: { type: "engine.stop" } });
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 30_000 });
    await expect(fetch(`${started.url}/api/v1/health`)).rejects.toThrow();
  }, 60_000);
});
