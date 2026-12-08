import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newId, nowIso, type Approval, type ApprovalService, type BudgetService, type DriverRunRequest, type ExternalAgentDriver, type McpHub, type Usage } from "@teambot/contracts";
import { cliToolAction, MCP_ENV } from "../src/index.ts";
import { harness, makeAgent, makeTask, say, type Harness } from "./fakes.ts";

type Script = (req: DriverRunRequest, turn: number) => Promise<{ sessionId?: string; finish: "stop" | "error" | "stopped" | "limit"; error?: string }>;

class FakeDriver implements ExternalAgentDriver {
  readonly id = "cli:fake";
  readonly label = "Fake CLI";
  readonly requests: DriverRunRequest[] = [];
  ok = true;
  private turn = 0;
  private readonly script: Script;
  constructor(script: Script) {
    this.script = script;
  }
  async available() {
    return { ok: this.ok, loggedIn: this.ok, ...(this.ok ? {} : { detail: "not installed" }) };
  }
  async run(req: DriverRunRequest) {
    this.requests.push(req);
    const res = await this.script(req, this.turn++);
    const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 };
    return { usage, ...res };
  }
}

const mcp = { serveTeamBotTools: async () => ({ stdioCommand: ["node", "teambot-mcp.ts"], httpUrl: "http://127.0.0.1:1/mcp" }) } as unknown as McpHub;
const cliAgent = (over: Record<string, unknown> = {}) => makeAgent({ model: { primary: "cli:fake" }, ...over });

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});
function workdir(): string {
  tmp = mkdtempSync(join(tmpdir(), "tb-engine-"));
  return tmp;
}

describe("external agent CLIs", () => {
  it("runs the turn on the driver with the assembled prompt and TeamBot's MCP server, mapping events", async () => {
    const recorded: Usage[] = [];
    const budget: BudgetService = { record: (_a, u) => void recorded.push(u), allow: () => true, spent: () => 0 };
    const driver = new FakeDriver(async (req) => {
      req.onEvent({ type: "text", delta: "Checking. " });
      req.onEvent({ type: "tool-call", callId: "toolu_1", toolId: "Read", input: { path: "a.md" } });
      req.onEvent({ type: "tool-result", callId: "toolu_1", output: "content" });
      req.onEvent({ type: "text", delta: "Done." });
      req.onEvent({ type: "usage", usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, costUsd: 0.01 } });
      return { sessionId: "sess_1", finish: "stop" };
    });
    const dir = workdir();
    const h = harness([], { drivers: [driver], mcp, budget, workdirFor: () => dir });
    const run = await h.runtime.run({ agent: cliAgent(), input: "Summarise a.md" });

    expect(run.status).toBe("succeeded");
    expect(run.model).toBe("cli:fake");
    expect(run.usage.costUsd).toBeCloseTo(0.01);
    expect(recorded).toHaveLength(1);
    const req = driver.requests[0] as DriverRunRequest;
    expect(req.cwd).toBe(dir);
    expect(req.input).toBe("Summarise a.md");
    expect(req.system).toContain("You look after the websites' search rankings.");
    expect(req.mcpServers).toEqual([
      { id: "teambot", label: "TeamBot", enabled: true, transport: { kind: "stdio", command: "node", args: ["teambot-mcp.ts"], env: { [MCP_ENV.agentId]: "agt_seo", [MCP_ENV.runId]: run.id } } },
    ]);
    expect(h.types(run.id)).toEqual(["run.started", "run.text", "run.tool.call", "run.tool.result", "run.text", "run.usage", "run.finished"]);
    expect(h.runtime.transcript(run.id).map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
  });

  it("resumes the CLI session per thread", async () => {
    const driver = new FakeDriver(async (_req, turn) => ({ sessionId: `sess_${turn}`, finish: "stop" }));
    const h = harness([], { drivers: [driver], workdirFor: () => workdir() });
    await h.runtime.run({ agent: cliAgent(), input: "one", threadId: "thr_1" });
    await h.runtime.run({ agent: cliAgent(), input: "two", threadId: "thr_1" });
    await h.runtime.run({ agent: cliAgent(), input: "three", threadId: "thr_2" });
    expect(driver.requests.map((r) => r.resumeSessionId)).toEqual([undefined, "sess_0", undefined]);
  });

  it("records task_report calls that arrive through the MCP server (ToolGate) for the run", async () => {
    let h: Harness | undefined;
    const driver = new FakeDriver(async (req) => {
      const runId = req.mcpServers[0]?.transport.kind === "stdio" ? req.mcpServers[0].transport.env?.[MCP_ENV.runId] : undefined;
      const result = await h?.gate.call(
        { id: newId("tcl"), runId: runId ?? "", agentId: req.agent.id, toolId: "task_report", input: { outcome: "nothing-needed", summary: "Stable", evidence: [{ claim: "No 404s", source: "crawler" }] }, at: nowIso() },
        { agent: req.agent, runId: runId ?? "" },
      );
      req.onEvent({ type: "tool-call", callId: "c_1", toolId: "mcp__teambot__task_report", input: {} });
      req.onEvent({ type: "tool-result", callId: "c_1", output: result?.output });
      return { sessionId: "s", finish: "stop" };
    });
    h = harness([], { drivers: [driver], mcp, workdirFor: () => workdir() });
    const run = await h.runtime.run({ agent: cliAgent(), input: "check", task: makeTask() });
    expect(run.status).toBe("succeeded");
    expect(run.report).toMatchObject({ outcome: "nothing-needed", by: "agent" });
    expect(driver.requests).toHaveLength(1);
  });

  it("nudges for a missing task report with a follow-up turn on the same session", async () => {
    const driver = new FakeDriver(async () => ({ sessionId: "s1", finish: "stop" }));
    const h = harness([], { drivers: [driver], workdirFor: () => workdir() });
    await h.runtime.run({ agent: cliAgent(), input: "check", task: makeTask() });
    expect(driver.requests).toHaveLength(2);
    expect(driver.requests[1]?.resumeSessionId).toBe("s1");
    expect(driver.requests[1]?.input).toContain("task_report");
  });

  it("applies the agent's policy to the CLI's own tools and asks approval for 'ask'", async () => {
    const answers: Record<string, boolean> = {};
    const requested: unknown[] = [];
    const approvals = {
      request: (a: Record<string, unknown>) => {
        requested.push(a);
        return { ...a, id: "apr_1", status: "pending", payload: {}, createdAt: nowIso() } as unknown as Approval;
      },
      waitFor: async (id: string) => ({ id, status: "approved" }) as Approval,
    } as unknown as ApprovalService;
    const driver = new FakeDriver(async (req) => {
      for (const t of ["Read", "Edit", "Bash", "mcp__teambot__memory_search"]) answers[t] = await req.onPermission({ toolId: t, input: {}, description: `use ${t}` });
      return { finish: "stop" };
    });
    const agent = cliAgent({ access: { tools: ["*"], policy: { read: "always", write: "never", publish: "ask", "spend-money": "ask", "message-people": "ask", "system-change": "ask" } } });
    const h = harness([], { drivers: [driver], approvals, workdirFor: () => workdir() });
    await h.runtime.run({ agent, input: "x" });
    expect(answers).toEqual({ Read: true, Edit: false, Bash: true, mcp__teambot__memory_search: true });
    expect(requested).toHaveLength(1);
    expect(requested[0]).toMatchObject({ kind: "tool-call", agentId: "agt_seo", payload: { toolId: "Bash", action: "system-change" } });
  });

  it("denies 'ask' tools when no approval service is wired, and non-read tools at autonomy 0", async () => {
    const answers: boolean[] = [];
    const driver = new FakeDriver(async (req) => {
      answers.push(await req.onPermission({ toolId: "Bash", input: {}, description: "" }));
      answers.push(await req.onPermission({ toolId: "Write", input: {}, description: "" }));
      answers.push(await req.onPermission({ toolId: "Grep", input: {}, description: "" }));
      return { finish: "stop" };
    });
    const agent = cliAgent({ autonomy: 0, access: { tools: ["*"], policy: { read: "always", write: "always", publish: "ask", "spend-money": "ask", "message-people": "ask", "system-change": "ask" } } });
    const h = harness([], { drivers: [driver], workdirFor: () => workdir() });
    await h.runtime.run({ agent, input: "x" });
    expect(answers).toEqual([false, false, true]);
  });

  it("classifies CLI tool names", () => {
    expect(cliToolAction("Read")).toBe("read");
    expect(cliToolAction("MultiEdit")).toBe("write");
    expect(cliToolAction("Bash")).toBe("system-change");
    expect(cliToolAction("SomethingNew")).toBe("system-change");
  });

  it("falls back to a native model when the CLI is unavailable", async () => {
    const driver = new FakeDriver(async () => ({ finish: "stop" }));
    driver.ok = false;
    const h = harness([say("native answer")], { drivers: [driver] });
    const run = await h.runtime.run({ agent: cliAgent({ model: { primary: "cli:fake", fallback: ["anthropic:test-model"] } }), input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.model).toBe("anthropic:test-model");
    expect(driver.requests).toHaveLength(0);
  });

  it("fails with the reason when no driver or fallback is available", async () => {
    const h = harness([]);
    const run = await h.runtime.run({ agent: cliAgent(), input: "x" });
    expect(run.status).toBe("failed");
    expect(run.error).toBe("No driver is installed for cli:fake");
  });

  it("pauses when the subscription limit is reached", async () => {
    const driver = new FakeDriver(async () => ({ finish: "limit", error: "5-hour window used up" }));
    const h = harness([], { drivers: [driver], workdirFor: () => workdir() });
    const run = await h.runtime.run({ agent: cliAgent(), input: "x" });
    expect(run.status).toBe("paused");
    expect(run.error).toBe("5-hour window used up");
  });

  it("turns a steer into a follow-up turn when the driver cannot steer", async () => {
    let h: Harness | undefined;
    let runId = "";
    const driver = new FakeDriver(async (_req, turn) => {
      if (turn === 0) await h?.runtime.steer(runId, "Also check the blog");
      return { sessionId: "s1", finish: "stop" };
    });
    h = harness([], { drivers: [driver], workdirFor: () => workdir() });
    const started = h.runtime.start({ agent: cliAgent(), input: "Check the shop" });
    runId = started.runId;
    const run = await started.done;
    expect(run.status).toBe("succeeded");
    expect(driver.requests.map((r) => [r.input, r.resumeSessionId])).toEqual([
      ["Check the shop", undefined],
      ["Also check the blog", "s1"],
    ]);
  });

  it("aborts the CLI turn when it loops on the same tool call", async () => {
    const driver = new FakeDriver(async (req) => {
      for (let i = 0; i < 10 && !req.signal?.aborted; i++) {
        req.onEvent({ type: "tool-call", callId: `c${i}`, toolId: "Bash", input: { command: "npm test" } });
        req.onEvent({ type: "tool-result", callId: `c${i}`, output: "1 failing", isError: true });
      }
      return { finish: req.signal?.aborted ? "stopped" : "stop" };
    });
    const h = harness([], { drivers: [driver], workdirFor: () => workdir() });
    const run = await h.runtime.run({ agent: cliAgent(), input: "fix tests", task: makeTask() });
    expect(run.status).toBe("stopped");
    expect(run.report).toMatchObject({ outcome: "needs-decision", reason: "loop-detected" });
    expect(h.events.filter((e) => e.type === "run.tool.call")).toHaveLength(3);
  });

  it("stops the CLI run on stop()", async () => {
    const driver = new FakeDriver(
      (req) =>
        new Promise((resolve) => {
          req.signal?.addEventListener("abort", () => resolve({ finish: "stopped" }));
        }),
    );
    const h = harness([], { drivers: [driver], workdirFor: () => workdir() });
    const { runId, done } = h.runtime.start({ agent: cliAgent(), input: "x" });
    await new Promise((r) => setTimeout(r, 10));
    await h.runtime.stop(runId);
    expect((await done).status).toBe("stopped");
  });
});
