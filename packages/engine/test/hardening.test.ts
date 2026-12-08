import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newId, nowIso, type ApprovalService, type DriverRunRequest, type ExternalAgentDriver, type GenerateRequest, type McpHub, type MemoryService } from "@teambot/contracts";
import { callTool, deferred, FakeGate, harness, lastToolResult, makeAgent, makeTask, say, tool, type Harness } from "./fakes.ts";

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
  };
}
const cliAgent = () => makeAgent({ model: { primary: "cli:fake" } });

describe("run-ending tools stop the rest of the step", () => {
  it("does not execute tool calls that come after an unanswered ask_user in the same step", async () => {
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
    expect(run.report).toMatchObject({ reason: "asked-user" });
    expect(published).toBe(0);
    expect(gate.calls.map((c) => c.toolId)).toEqual(["ask_user"]);
  });

  it("skips the rest of a tool_call batch once task_report ended the run", async () => {
    const gate = new FakeGate();
    let sent = 0;
    gate.register(tool("send_mail", { deferred: true, description: "Send an e-mail" }), async () => ++sent);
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

describe("approval service failures", () => {
  it("returns a failed tool result instead of failing the run when waitFor rejects", async () => {
    const gate = new FakeGate();
    gate.register(tool("send_newsletter"), async () => "sent");
    gate.pending.set("send_newsletter", "apr_1");
    const approvals = { waitFor: async () => Promise.reject(new Error("queue offline")) } as unknown as ApprovalService;
    const h = harness([callTool("send_newsletter"), say("Could not get approval.")], { tools: gate, approvals });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(run.status).toBe("succeeded");
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toMatchObject({ gate: "denied", error: expect.stringContaining("queue offline") });
  });
});

describe("core tools are bound to the calling agent's own run", () => {
  it("refuses a core tool call that names another agent's run", async () => {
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
    h = harness([callTool("probe"), say("done")], { tools: gate });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    expect(other).toMatchObject({ ok: false, error: expect.stringContaining("belongs to another agent") });
    expect(run.report).toBeUndefined();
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
    const { runId, done } = h.runtime.start({ agent: makeAgent(), input: "x" });
    await capturing.promise;
    expect(h.runtime.active()).toEqual([]);
    await expect(h.runtime.steer(runId, "one more thing")).rejects.toThrow("not running");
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
    expect(run.report).toMatchObject({ outcome: "needs-decision", reason: "loop-detected" });
  });

  it("does not cache a failed MCP server start", async () => {
    let attempts = 0;
    const mcp = {
      serveTeamBotTools: async () => {
        if (++attempts === 1) throw new Error("port in use");
        return { stdioCommand: ["node", "mcp.ts"], httpUrl: "http://127.0.0.1:1/mcp" };
      },
    } as unknown as McpHub;
    const d = driver(async () => ({ finish: "stop" }));
    const dir = workdir();
    const h = harness([], { drivers: [d], mcp, workdirFor: () => dir });
    const first = await h.runtime.run({ agent: cliAgent(), input: "x" });
    expect(first.status).toBe("failed");
    expect(first.error).toContain("port in use");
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
    expect(run.error).toContain("not a valid folder name");
    expect(d.requests).toHaveLength(0);
  });
});
