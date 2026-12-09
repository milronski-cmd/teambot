import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newId, nowIso, type DriverRunRequest, type ExternalAgentDriver, type McpHub, type McpRunAccess, type MemoryService } from "@teambot/contracts";
import { callTool, deferred, FakeGate, harness, makeAgent, makeTask, say, tool, type Harness } from "./fakes.ts";

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});
const workdir = () => (tmp = mkdtempSync(join(tmpdir(), "tb-engine-")));

function driver(run: (req: DriverRunRequest) => Promise<{ sessionId?: string; finish: "stop" | "error" | "stopped" | "limit" }>): ExternalAgentDriver & { requests: DriverRunRequest[] } {
  const requests: DriverRunRequest[] = [];
  return {
    id: "cli:fake",
    label: "Fake CLI",
    requests,
    available: async () => ({ ok: true, loggedIn: true }),
    run: async (req) => {
      requests.push(req);
      return { usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, ...(await run(req)) };
    },
    close: async () => {},
  };
}
const cliAgent = () => makeAgent({ model: { primary: "cli:fake" } });

describe("run-ending tools stop the rest of the step", () => {
  it("does not execute tool calls that come after ask_user in the same step", async () => {
    const gate = new FakeGate();
    let published = 0;
    gate.register(tool("publish_post", { action: "publish" }), async () => ++published);
    const h = harness(
      [[
        { type: "tool-call", callId: "c1", toolId: "ask_user", input: { question: "May I publish the post?" } },
        { type: "tool-call", callId: "c2", toolId: "publish_post", input: {} },
        { type: "finish", reason: "tool-calls", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: 0 }, model: "anthropic:test-model" },
      ]],
      { tools: gate },
    );
    const run = await h.runtime.run({ agent: makeAgent(), input: "Publish when ready", task: makeTask() });
    expect(run.status).toBe("paused");
    expect(run.report).toMatchObject({ outcome: "ask-user" });
    expect(published).toBe(0);
    expect(gate.calls.map((c) => c.toolId)).toEqual(["ask_user"]);
    const results = h.runtime.transcript(run.id).at(-1)?.parts.map((p) => (p.type === "tool-result" ? JSON.stringify(p.output) : ""));
    expect(results?.[1]).toContain("Skipped");
  });

  it("skips the rest of a tool_call batch once task_report ended the run", async () => {
    const gate = new FakeGate();
    let sent = 0;
    gate.register(tool("send_mail", { deferred: true, description: "Send an e-mail", action: "message-people" }), async () => ++sent);
    const h = harness(
      [
        callTool("tool_call", {
          calls: [
            { name: "task_report", arguments: { outcome: "nothing-needed", summary: "Inbox is empty", evidence: [{ claim: "0 unread", source: "imap" }] } },
            { name: "send_mail", arguments: {} },
          ],
        }),
      ],
      { tools: gate },
    );
    const run = await h.runtime.run({ agent: makeAgent(), input: "Check the inbox", task: makeTask() });
    expect(run.report).toMatchObject({ outcome: "nothing-needed", by: "agent" });
    expect(sent).toBe(0);
  });
});

describe("engine tools are bound to the calling agent's own run", () => {
  it("refuses an engine tool call that names another agent's run", async () => {
    let h: Harness | undefined;
    let other: unknown;
    const gate = new FakeGate();
    gate.register(tool("probe"), async (_input, tctx) => {
      other = await h?.gate.call(
        { id: newId("tcl"), runId: tctx.runId, agentId: "agt_other", toolId: "task_report", input: { outcome: "failed", summary: "hijack" }, at: nowIso() },
        { agent: makeAgent({ id: "agt_other", slug: "other" }), runId: tctx.runId },
      );
      return "ok";
    });
    h = harness([callTool("probe"), say("done"), say("still done")], { tools: gate });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    expect(other).toMatchObject({ ok: false, error: expect.stringContaining("belongs to another agent") });
    expect(run.report).toMatchObject({ by: "engine", reason: "no-report" });
  });

  it("refuses an engine tool call for a run that is not active", async () => {
    const h = harness([]);
    const res = await h.gate.call(
      { id: newId("tcl"), runId: "run_gone", agentId: "agt_seo", toolId: "task_report", input: { outcome: "failed", summary: "late" }, at: nowIso() },
      { agent: makeAgent(), runId: "run_gone" },
    );
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining("not active") });
  });
});

describe("run lifecycle", () => {
  it("is no longer active (steer refused) while after-run work is still going", async () => {
    const capture = deferred<void>();
    const capturing = deferred<void>();
    const memory = {
      contextFor: async () => [],
      captureFromTurn: async () => {
        capturing.resolve();
        await capture.promise;
        return [];
      },
    } as unknown as MemoryService;
    const h = harness([say("Hoi")], { memory });
    const { run, done } = h.runtime.start({ agent: makeAgent(), input: "x" });
    await capturing.promise;
    expect(h.runtime.active()).toEqual([]);
    await expect(h.runtime.steer(run.id, "one more thing")).rejects.toThrow("not running");
    capture.resolve();
    expect((await done).status).toBe("succeeded");
  });
});

describe("external CLI hardening", () => {
  it("keeps the loop-detected outcome when the driver rejects after the engine aborted its turn", async () => {
    const d = driver(async (req) => {
      for (let i = 0; i < 10; i++) {
        req.signal?.throwIfAborted();
        req.onEvent({ type: "tool-call", callId: `c${i}`, toolId: "Bash", input: { command: "npm test" } });
        req.onEvent({ type: "tool-result", callId: `c${i}`, output: "1 failing", isError: true });
      }
      return { finish: "stop" };
    });
    const h = harness([], { drivers: [d], workdirFor: () => workdir() });
    const run = await h.runtime.run({ agent: cliAgent(), input: "fix tests", task: makeTask() });
    expect(run.status).toBe("stopped");
    expect(run.report).toMatchObject({ outcome: "stuck", reason: "loop-detected" });
  });

  it("fails the run clearly when TeamBot's MCP access cannot be issued, and tries again on the next run", async () => {
    let attempts = 0;
    const access: McpRunAccess = {
      token: "t",
      http: { id: "teambot", label: "TeamBot", enabled: true, transport: { kind: "http", url: "http://127.0.0.1:1/mcp" } },
      stdio: { id: "teambot", label: "TeamBot", enabled: true, transport: { kind: "stdio", command: "node" } },
      revoke: () => {},
    };
    const mcp = {
      issueRunAccess: async () => {
        if (++attempts === 1) throw new Error("server not started");
        return access;
      },
    } as unknown as McpHub;
    const d = driver(async () => ({ finish: "stop" }));
    const dir = workdir();
    const h = harness([], { drivers: [d], mcp, workdirFor: () => dir });
    const first = await h.runtime.run({ agent: cliAgent(), input: "x" });
    expect(first.status).toBe("failed");
    expect(first.error).toContain("could not be made available to Fake CLI: server not started");
    const second = await h.runtime.run({ agent: cliAgent(), input: "x" });
    expect(second.status).toBe("succeeded");
    expect(d.requests).toHaveLength(1);
  });

  it("caps large CLI tool outputs in the stored transcript", async () => {
    const d = driver(async (req) => {
      req.onEvent({ type: "tool-call", callId: "c1", toolId: "Read", input: { path: "big.log" } });
      req.onEvent({ type: "tool-result", callId: "c1", output: "x".repeat(5000) });
      return { finish: "stop" };
    });
    const h = harness([], { drivers: [d], workdirFor: () => workdir(), limits: { maxToolResultChars: 1000 } });
    const run = await h.runtime.run({ agent: cliAgent(), input: "read it" });
    const part = h.runtime.transcript(run.id).flatMap((m) => m.parts).find((p) => p.type === "tool-result");
    expect(part && part.type === "tool-result" ? String(part.output).length : 0).toBeLessThan(1200);
  });

  it("refuses a slug that would escape the agents folder", async () => {
    const d = driver(async () => ({ finish: "stop" }));
    const h = harness([], { drivers: [d] });
    const previous = process.env["TEAMBOT_HOME"];
    process.env["TEAMBOT_HOME"] = join(workdir(), "a", "b");
    const run = await h.runtime
      .run({ agent: { ...cliAgent(), slug: "../../evil" }, input: "x" })
      .finally(() => (previous === undefined ? delete process.env["TEAMBOT_HOME"] : (process.env["TEAMBOT_HOME"] = previous)));
    expect(run.status).toBe("failed");
    expect(run.error).toContain("cannot be used as a folder name");
    expect(d.requests).toHaveLength(0);
  });
});
