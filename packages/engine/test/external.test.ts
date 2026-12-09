import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { newId, nowIso, type Approval, type ApprovalService, type BudgetService, type DriverRunRequest, type ExternalAgentDriver, type McpHub, type McpRunAccess, type Message, type ProviderStatus, type Usage, type UsageMeta } from "@teambot/contracts";
import { cliToolAction } from "../src/index.ts";
import { deferred, harness, makeAgent, makeTask, say, ScriptedModel, type Harness } from "./fakes.ts";

type Script = (req: DriverRunRequest, turn: number) => Promise<{ sessionId?: string; finish: "stop" | "error" | "stopped" | "limit"; error?: string }>;

class FakeDriver implements ExternalAgentDriver {
  readonly id = "cli:fake";
  readonly label = "Fake CLI";
  readonly requests: DriverRunRequest[] = [];
  readonly steered: [string, string][] = [];
  ok = true;
  windows: ProviderStatus["usageWindows"] | undefined;
  availableDelayMs = 0;
  steerable = false;
  private turn = 0;
  private readonly script: Script;
  constructor(script: Script) {
    this.script = script;
  }
  async available() {
    if (this.availableDelayMs) await new Promise((r) => setTimeout(r, this.availableDelayMs));
    return { ok: this.ok, loggedIn: this.ok, ...(this.ok ? {} : { detail: "not installed" }) };
  }
  async usageWindows() {
    return this.windows ?? [];
  }
  async run(req: DriverRunRequest) {
    this.requests.push(req);
    const res = await this.script(req, this.turn++);
    const usage: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 };
    return { usage, ...res };
  }
  readonly forgotten: [string, string][] = [];
  async forgetSession(sessionId: string, cwd: string) {
    this.forgotten.push([sessionId, cwd]);
  }
  async close() {}
  get steer(): ExternalAgentDriver["steer"] {
    return this.steerable ? async (sessionId: string, text: string) => void this.steered.push([sessionId, text]) : undefined;
  }
}

function fakeMcp(): McpHub & { issued: { runId: string; taskId?: string; agentId: string }[]; revoked: number } {
  const hub = {
    issued: [] as { runId: string; taskId?: string; agentId: string }[],
    revoked: 0,
    async issueRunAccess(scope: { agent: { id: string }; runId: string; taskId?: string }): Promise<McpRunAccess> {
      hub.issued.push({ runId: scope.runId, agentId: scope.agent.id, ...(scope.taskId ? { taskId: scope.taskId } : {}) });
      return {
        token: `tok_${scope.runId}`,
        http: { id: "teambot", label: "TeamBot", enabled: true, transport: { kind: "http", url: "http://127.0.0.1:1/mcp", headers: { authorization: `Bearer tok_${scope.runId}` } } },
        stdio: { id: "teambot", label: "TeamBot", enabled: true, transport: { kind: "stdio", command: "node", args: ["proxy.ts"], env: { TEAMBOT_MCP_TOKEN: `tok_${scope.runId}` } } },
        revoke: () => void hub.revoked++,
      };
    },
  };
  return hub as unknown as McpHub & typeof hub;
}

const cliAgent = (over: Record<string, unknown> = {}) => makeAgent({ model: { primary: "cli:fake" }, ...over });
const isNudge = (req: DriverRunRequest): boolean => req.input.includes("task_report");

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
  it("runs the turn with the stable prompt as system, the per-run parts as context and a per-run MCP access", async () => {
    const recorded: [Usage, UsageMeta | undefined][] = [];
    const budget: BudgetService = {
      record: (_a, u, _r, meta) => void recorded.push([u, meta]),
      allow: () => true,
      spent: () => 0,
      usage: () => ({ usd: 0, tokens: 0, subscriptionTokens: 0, turns: 0 }),
    };
    const driver = new FakeDriver(async (req) => {
      req.onEvent({ type: "text", delta: "Checking. " });
      req.onEvent({ type: "tool-call", callId: "toolu_1", toolId: "Read", input: { path: "a.md" } });
      req.onEvent({ type: "tool-result", callId: "toolu_1", output: "content" });
      req.onEvent({ type: "tool-call", callId: "toolu_2", toolId: "mcp:teambot:memory_search", input: { query: "a" } });
      req.onEvent({ type: "tool-result", callId: "toolu_2", output: [] });
      req.onEvent({ type: "text", delta: "Done." });
      req.onEvent({ type: "usage", usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, costUsd: 0.01 } });
      return { sessionId: "sess_1", finish: "stop" };
    });
    const mcp = fakeMcp();
    const dir = workdir();
    const h = harness([], { drivers: [driver], mcp, budget, workdirFor: () => dir });
    const run = await h.runtime.run({ agent: cliAgent(), input: "Summarise a.md", context: ["Site: example.nl"] });

    expect(run.status).toBe("succeeded");
    expect(run.model).toBe("cli:fake");
    expect(run.usage.costUsd).toBeCloseTo(0.01);
    expect(run.output).toBe("Done.");
    expect(recorded.map(([u, meta]) => [u.inputTokens + u.outputTokens > 0, meta])).toEqual([
      [true, { billing: "subscription" }],
      [false, { billing: "subscription", turns: 1 }],
    ]);
    const req = driver.requests[0] as DriverRunRequest;
    expect(req.cwd).toBe(dir);
    expect(req.input).toBe("Summarise a.md");
    expect(req.system).toContain("You look after the websites' search rankings.");
    expect(req.system).not.toContain("Today is");
    expect(req.context?.join("\n")).toMatch(/Today is \d{4}-\d{2}-\d{2}/);
    expect(req.context?.join("\n")).toContain("Site: example.nl");
    expect(req.mcpServers.map((s) => s.transport.kind)).toEqual(["http", "stdio"]);
    expect(mcp.issued).toEqual([{ runId: run.id, agentId: "agt_seo" }]);
    expect(mcp.revoked).toBe(1);
    expect(JSON.stringify(req.mcpServers)).not.toContain("TEAMBOT_AGENT_ID");
    expect(h.types(run.id)).toEqual(["run.started", "run.text", "run.tool.call", "run.tool.result", "run.text", "run.usage", "run.updated", "run.updated", "run.finished"]);
    const traced = h.events.filter((e) => e.type === "run.tool.call").map((e) => (e.type === "run.tool.call" ? e.data.toolId : ""));
    expect(traced).toEqual(["Read"]);
    expect(h.runtime.transcript(run.id).map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "tool", "assistant"]);
  });

  it("sends context only on the first turn of a run", async () => {
    let h: Harness | undefined;
    let runId = "";
    const driver = new FakeDriver(async (_req, turn) => {
      if (turn === 0) await h?.runtime.steer(runId, "Also check the blog");
      return { sessionId: "s1", finish: "stop" };
    });
    h = harness([], { drivers: [driver], workdirFor: () => workdir() });
    const started = h.runtime.start({ agent: cliAgent(), input: "Check the shop" });
    runId = started.run.id;
    const run = await started.done;
    expect(run.status).toBe("succeeded");
    expect(driver.requests.map((r) => [r.input, r.resumeSessionId, r.context === undefined])).toEqual([
      ["Check the shop", undefined, false],
      ["Also check the blog", "s1", true],
    ]);
  });

  it("steers a new session during its first turn once the CLI confirmed the session (onSession)", async () => {
    let h: Harness | undefined;
    let runId = "";
    const driver = new FakeDriver(async (req) => {
      req.onSession?.("sess_new");
      await h?.runtime.steer(runId, "Focus on the prices page");
      return { sessionId: "sess_new", finish: "stop" };
    });
    driver.steerable = true;
    h = harness([], { drivers: [driver], workdirFor: () => workdir() });
    const started = h.runtime.start({ agent: cliAgent(), input: "Audit" });
    runId = started.run.id;
    await started.done;
    expect(driver.steered).toEqual([["sess_new", "Focus on the prices page"]]);
    expect(driver.requests).toHaveLength(1);
  });

  it("tells a resumed thread session what was posted since its last reply, such as a task result", async () => {
    const msgs: Message[] = [];
    const post = (role: Message["role"], text: string, extra: Partial<Message> = {}): Message => ({ id: newId("msg"), threadId: "thr_1", role, text, cards: [], at: nowIso(), ...extra });
    const driver = new FakeDriver(async (_req, turn) => ({ sessionId: `sess_${turn}`, finish: "stop" }));
    const h = harness([], { drivers: [driver], threads: { messages: () => msgs } as never, workdirFor: () => workdir() });
    const agent = cliAgent();
    msgs.push(post("user", "Fix the ISDE page"));
    const first = await h.runtime.run({ agent, input: "Fix the ISDE page", threadId: "thr_1" });
    msgs.push(post("agent", "I started a task for the SEO specialist; it is running.", { agentId: agent.id, runId: first.id }));
    msgs.push(post("agent", "Stuck: web-fetch was refused.", { agentId: "agt_spec", cards: [{ type: "task-result", data: { taskId: "tsk_1", outcome: "failed" } }] }));
    msgs.push(post("user", "Is the SEO task done?"));
    await h.runtime.run({ agent, input: "Is the SEO task done?", threadId: "thr_1" });
    expect(driver.requests[1]?.resumeSessionId).toBe("sess_0");
    const context = driver.requests[1]?.context?.join("\n") ?? "";
    expect(context).toContain("New in this conversation");
    expect(context).toContain("Colleague agt_spec (result of task tsk_1: failed): Stuck: web-fetch was refused.");
    expect(context).not.toContain("it is running");
    expect(context).not.toContain("Is the SEO task done?");
    expect(context).not.toContain("Fix the ISDE page");
  });

  it("resumes the CLI session per thread and gives a fresh session the thread history as context", async () => {
    const driver = new FakeDriver(async (_req, turn) => ({ sessionId: `sess_${turn}`, finish: "stop" }));
    const threads = { messages: () => [{ id: "m1", threadId: "thr_1", role: "user", text: "Earlier question", cards: [], at: "" }] } as never;
    const h = harness([], { drivers: [driver], threads, workdirFor: () => workdir() });
    await h.runtime.run({ agent: cliAgent(), input: "one", threadId: "thr_1" });
    await h.runtime.run({ agent: cliAgent(), input: "two", threadId: "thr_1" });
    await h.runtime.run({ agent: cliAgent(), input: "three", threadId: "thr_2" });
    expect(driver.requests.map((r) => r.resumeSessionId)).toEqual([undefined, "sess_0", undefined]);
    expect(driver.requests[0]?.context?.join("\n")).toContain("User: Earlier question");
    expect(driver.requests[1]?.context?.join("\n")).not.toContain("Earlier question");
  });

  it("continues a paused task in the same CLI session", async () => {
    let h: Harness | undefined;
    const driver = new FakeDriver(async (req, turn) => {
      if (turn === 0) {
        await h?.gate.call(
          { id: newId("tcl"), runId: h.runtime.active()[0] ?? "", agentId: req.agent.id, toolId: "ask_user", input: { question: "Which page?" }, at: nowIso() },
          { agent: req.agent, runId: h.runtime.active()[0] ?? "" },
        );
        return { sessionId: "sess_task", finish: "stop" };
      }
      await h?.gate.call(
        { id: newId("tcl"), runId: h.runtime.active()[0] ?? "", agentId: req.agent.id, toolId: "task_report", input: { outcome: "failed", summary: "no access" }, at: nowIso() },
        { agent: req.agent, runId: h.runtime.active()[0] ?? "" },
      );
      return { sessionId: "sess_task", finish: "stop" };
    });
    h = harness([], { drivers: [driver], workdirFor: () => workdir() });
    const first = await h.runtime.run({ agent: cliAgent(), input: "check", task: makeTask() });
    expect(first.report).toMatchObject({ outcome: "ask-user" });
    await h.runtime.run({ agent: cliAgent(), input: "The prices page", task: makeTask() });
    expect(driver.requests.map((r) => r.resumeSessionId)).toEqual([undefined, "sess_task"]);
  });

  it("records task_report calls that arrive through the MCP server (ToolGate) for the run", async () => {
    let h: Harness | undefined;
    const mcp = fakeMcp();
    const driver = new FakeDriver(async (req) => {
      const runId = mcp.issued.at(-1)?.runId ?? "";
      const result = await h?.gate.call(
        { id: newId("tcl"), runId, agentId: req.agent.id, toolId: "task_report", input: { outcome: "nothing-needed", summary: "Stable", evidence: [{ claim: "No 404s", source: "crawler" }] }, at: nowIso() },
        { agent: req.agent, runId },
      );
      req.onEvent({ type: "tool-call", callId: "c_1", toolId: "mcp:teambot:task_report", input: {} });
      req.onEvent({ type: "tool-result", callId: "c_1", output: result?.output });
      return { sessionId: "s", finish: "stop" };
    });
    h = harness([], { drivers: [driver], mcp, workdirFor: () => workdir() });
    const run = await h.runtime.run({ agent: cliAgent(), input: "check", task: makeTask() });
    expect(run.status).toBe("succeeded");
    expect(run.report).toMatchObject({ outcome: "nothing-needed", by: "agent" });
    expect(driver.requests).toHaveLength(1);
    expect(h.events.some((e) => e.type === "run.tool.call")).toBe(false);
  });

  it("nudges for a missing task report with a follow-up turn on the same session, then reports no-report", async () => {
    const driver = new FakeDriver(async () => ({ sessionId: "s1", finish: "stop" }));
    const h = harness([], { drivers: [driver], workdirFor: () => workdir() });
    const run = await h.runtime.run({ agent: cliAgent(), input: "check", task: makeTask() });
    expect(driver.requests).toHaveLength(2);
    expect(driver.requests[1]?.resumeSessionId).toBe("s1");
    expect(driver.requests[1]?.input).toContain("task_report");
    expect(run.report).toMatchObject({ outcome: "stuck", reason: "no-report", by: "engine" });
  });

  it("applies the agent's policy to the CLI's own tools and asks approval for 'ask'", async () => {
    const answers: Record<string, boolean> = {};
    const requested: unknown[] = [];
    const approvals = {
      request: (a: Record<string, unknown>) => {
        requested.push(a);
        return { ...a, id: newId("apr"), status: "pending", payload: {}, createdAt: nowIso() } as unknown as Approval;
      },
      waitFor: async (id: string) => ({ id, status: "approved" }) as Approval,
    } as unknown as ApprovalService;
    const driver = new FakeDriver(async (req) => {
      if (isNudge(req)) return { finish: "stop" };
      for (const t of ["Read", "Edit", "Bash", "mcp:teambot:memory_search"]) answers[t] = await req.onPermission({ toolId: t, input: {}, description: `use ${t}` });
      return { finish: "stop" };
    });
    const agent = cliAgent({ autonomy: 2, access: { tools: ["*"], policy: { read: "always", write: "never", "system-change": "ask" } } });
    const h = harness([], { drivers: [driver], approvals, workdirFor: () => workdir() });
    await h.runtime.run({ agent, input: "x", task: makeTask() });
    expect(answers).toEqual({ Read: true, Edit: false, Bash: true, "mcp:teambot:memory_search": true });
    expect(requested).toHaveLength(1);
    expect(requested[0]).toMatchObject({ kind: "tool-call", agentId: "agt_seo", payload: { toolId: "Bash", action: "system-change" } });
  });

  it("publishes a CLI tool the policy or the person refused as a lasting denial, so the task does not retry it", async () => {
    const approvals = {
      request: (a: Record<string, unknown>) => ({ ...a, id: newId("apr") }) as unknown as Approval,
      waitFor: async (id: string) => ({ id, status: "denied" }) as Approval,
    } as unknown as ApprovalService;
    const driver = new FakeDriver(async (req) => {
      if (isNudge(req)) return { finish: "stop" };
      const tools: [string, string][] = [["c1", "Edit"], ["c2", "Bash"], ["c3", "Read"]];
      for (const [callId, toolId] of tools) {
        req.onEvent({ type: "tool-call", callId, toolId, input: {} });
        const ok = await req.onPermission({ toolId, input: {}, description: "" });
        req.onEvent({ type: "tool-result", callId, output: ok ? "ok" : "denied", ...(ok ? {} : { isError: true }) });
      }
      return { finish: "stop" };
    });
    const agent = cliAgent({ autonomy: 2, access: { tools: ["*"], policy: { read: "always", write: "ask", "system-change": "ask" } } });
    const h = harness([], { drivers: [driver], approvals, workdirFor: () => workdir() });
    const run = await h.runtime.run({ agent: cliAgent({ autonomy: 2, access: { tools: ["*"], policy: { read: "always", write: "never", "system-change": "never" } } }), input: "x", task: makeTask() });
    const results = h.events.flatMap((e) => (e.type === "run.tool.result" && e.runId === run.id ? [e.data] : []));
    expect(results.map((r) => [r.gate, r.blockedBy])).toEqual([["denied", "policy"], ["denied", "policy"], ["allowed", undefined]]);
    const h2 = harness([], { drivers: [driver], approvals, workdirFor: () => workdir() });
    const run2 = await h2.runtime.run({ agent, input: "x", task: makeTask() });
    const asked = h2.events.flatMap((e) => (e.type === "run.tool.result" && e.runId === run2.id ? [e.data] : []));
    expect(asked.map((r) => [r.gate, r.blockedBy])).toEqual([["denied", "person"], ["denied", "person"], ["allowed", undefined]]);
  });

  it("uses DEFAULT_POLICY for missing kinds and the autonomy floor: level 0 only reads, level 1 asks", async () => {
    const answers: boolean[] = [];
    let requested = 0;
    const approvals = {
      request: (a: Record<string, unknown>) => (requested++, { ...a, id: newId("apr") }) as unknown as Approval,
      waitFor: async (id: string) => ({ id, status: "denied" }) as Approval,
    } as unknown as ApprovalService;
    const driver = new FakeDriver(async (req) => {
      if (isNudge(req)) return { finish: "stop" };
      answers.push(await req.onPermission({ toolId: "Write", input: {}, description: "" }));
      answers.push(await req.onPermission({ toolId: "Grep", input: {}, description: "" }));
      return { finish: "stop" };
    });
    const h0 = harness([], { drivers: [driver], approvals, workdirFor: () => workdir() });
    await h0.runtime.run({ agent: cliAgent({ autonomy: 0, access: { tools: ["*"], policy: { write: "always" } } }), input: "x", task: makeTask() });
    expect(answers).toEqual([false, true]);
    expect(requested).toBe(0);
    answers.length = 0;
    const h1 = harness([], { drivers: [driver], approvals, workdirFor: () => workdir() });
    await h1.runtime.run({ agent: cliAgent({ autonomy: 1, access: { tools: ["*"], policy: { write: "always" } } }), input: "x", task: makeTask() });
    expect(answers).toEqual([false, true]);
    expect(requested).toBe(1);
  });

  it("lets a chat run (no task) use the CLI's reading tools only; writing and shell are refused without an approval card", async () => {
    const answers: Record<string, boolean> = {};
    let requested = 0;
    const approvals = {
      request: (a: Record<string, unknown>) => (requested++, { ...a, id: newId("apr") }) as unknown as Approval,
      waitFor: async (id: string) => ({ id, status: "approved" }) as Approval,
    } as unknown as ApprovalService;
    const driver = new FakeDriver(async (req) => {
      for (const t of ["Read", "Grep", "Edit", "Write", "Bash", "mcp:teambot:task_create"]) answers[t] = await req.onPermission({ toolId: t, input: {}, description: "" });
      return { finish: "stop" };
    });
    const h = harness([], { drivers: [driver], approvals, workdirFor: () => workdir() });
    await h.runtime.run({ agent: cliAgent({ autonomy: 3, access: { tools: ["*"], policy: { write: "always", "system-change": "always" } } }), input: "x", threadId: "thr_1" });
    expect(answers).toEqual({ Read: true, Grep: true, Edit: false, Write: false, Bash: false, "mcp:teambot:task_create": true });
    expect(requested).toBe(0);
  });

  it("runs a cli:<name>/<model> ref on that driver with that model and records the model on the run", async () => {
    const driver = new FakeDriver(async () => ({ finish: "stop" }));
    const h = harness([], { drivers: [driver], workdirFor: () => workdir() });
    const run = await h.runtime.run({ agent: makeAgent({ model: { primary: "cli:fake/haiku" } }), input: "x", threadId: "thr_1" });
    expect(run.status).toBe("succeeded");
    expect(driver.requests[0]?.model).toBe("haiku");
    expect(run.model).toBe("cli:fake/haiku");
    await h.runtime.run({ agent: cliAgent(), input: "y", threadId: "thr_2" });
    expect(driver.requests[1]?.model).toBeUndefined();
  });

  it("lets the CLI forget a finished task turn's session, but keeps paused task sessions and chat sessions", async () => {
    let h: Harness | undefined;
    const dir = workdir();
    const driver = new FakeDriver(async (req, turn) => {
      const runId = h?.runtime.active()[0] ?? "";
      if (turn === 0) {
        await h?.gate.call({ id: newId("tcl"), runId, agentId: req.agent.id, toolId: "ask_user", input: { question: "Which page?" }, at: nowIso() }, { agent: req.agent, runId });
        return { sessionId: "sess_ask", finish: "stop" };
      }
      if (turn === 1) {
        await h?.gate.call({ id: newId("tcl"), runId, agentId: req.agent.id, toolId: "task_report", input: { outcome: "nothing-needed", summary: "Stable", evidence: [{ claim: "No 404s", source: "crawler" }] }, at: nowIso() }, { agent: req.agent, runId });
        return { sessionId: "sess_ask", finish: "stop" };
      }
      return { sessionId: "sess_chat", finish: "stop" };
    });
    h = harness([], { drivers: [driver], workdirFor: () => dir });
    await h.runtime.run({ agent: cliAgent(), input: "check", task: makeTask() });
    expect(driver.forgotten).toEqual([]);
    await h.runtime.run({ agent: cliAgent(), input: "The prices page", task: makeTask() });
    expect(driver.forgotten).toEqual([["sess_ask", dir]]);
    await h.runtime.run({ agent: cliAgent(), input: "hi", threadId: "thr_1" });
    expect(driver.forgotten).toHaveLength(1);
  });

  it("keeps the run waiting-approval until the last of concurrent permission waits is decided", async () => {
    const decisions = new Map<string, (a: Approval) => void>();
    const asked = deferred<void>();
    const approvals = {
      request: (a: Record<string, unknown>) => ({ ...a, id: newId("apr") }) as unknown as Approval,
      waitFor: (id: string) =>
        new Promise<Approval>((resolve) => {
          decisions.set(id, resolve);
          if (decisions.size === 2) asked.resolve();
        }),
    } as unknown as ApprovalService;
    let h: Harness | undefined;
    const statuses: string[] = [];
    const driver = new FakeDriver(async (req) => {
      if (isNudge(req)) return { finish: "stop" };
      const both = Promise.all([req.onPermission({ toolId: "Bash", input: { c: 1 }, description: "" }), req.onPermission({ toolId: "Bash", input: { c: 2 }, description: "" })]);
      await asked.promise;
      const id = h?.runtime.active()[0] ?? "";
      statuses.push(h?.runtime.get(id)?.status ?? "");
      const [first, second] = [...decisions.entries()];
      first?.[1]({ id: first[0], status: "approved" } as Approval);
      await new Promise((r) => setTimeout(r, 0));
      statuses.push(h?.runtime.get(id)?.status ?? "");
      second?.[1]({ id: second[0], status: "approved" } as Approval);
      await both;
      statuses.push(h?.runtime.get(id)?.status ?? "");
      return { finish: "stop" };
    });
    h = harness([], { drivers: [driver], approvals, workdirFor: () => workdir() });
    await h.runtime.run({ agent: cliAgent({ autonomy: 2 }), input: "x", task: makeTask() });
    expect(statuses).toEqual(["waiting-approval", "waiting-approval", "running"]);
  });

  it("classifies CLI tool names, also as the drivers spell them (web-search, web-fetch)", () => {
    expect(cliToolAction("Read")).toBe("read");
    expect(cliToolAction("MultiEdit")).toBe("write");
    expect(cliToolAction("Bash")).toBe("system-change");
    expect(cliToolAction("SomethingNew")).toBe("system-change");
    for (const id of ["web-search", "web-fetch", "WebSearch", "web_fetch", "claude:WebSearch"]) expect(cliToolAction(id)).toBe("read");
    expect(cliToolAction("shell")).toBe("system-change");
    expect(cliToolAction("edit")).toBe("write");
  });

  it("titles a CLI tool's approval card with what the call will do, in Settings.locale, with readable details", async () => {
    const requested: { title: string; explanation: string }[] = [];
    const approvals = {
      request: (a: { title: string; explanation: string }) => (requested.push(a), { ...a, id: newId("apr") }) as unknown as Approval,
      waitFor: async (id: string) => ({ id, status: "denied" }) as Approval,
    } as unknown as ApprovalService;
    let locale: "nl" | "en" = "nl";
    const driver = new FakeDriver(async (req) => {
      await req.onPermission({ toolId: "shell", input: { command: "npm run build", description: "Build the site" }, description: "npm run build\nBuild the site" });
      await req.onPermission({ toolId: "edit", input: { file_path: "C:/site/index.html", old_string: "a", new_string: "b" }, description: "C:/site/index.html" });
      locale = "en";
      await req.onPermission({ toolId: "web-search", input: { query: "isde subsidie warmtepomp 2027" }, description: "query: isde subsidie warmtepomp 2027" });
      await req.onPermission({ toolId: "mcp:wp:update_post", input: { id: 12, title: "Nieuw" }, description: "id: 12, title: Nieuw" });
      return { finish: "stop" };
    });
    const agent = cliAgent({ autonomy: 2, access: { tools: ["*"], policy: { read: "ask", write: "ask", "system-change": "ask" } } });
    const h = harness([], { drivers: [driver], approvals, workdirFor: () => workdir(), locale: () => locale });
    // A task run: in a chat run (no task) the CLI's writing and shell tools are refused before any card is made.
    await h.runtime.run({ agent, input: "x", task: makeTask() });
    expect(requested.map((r) => r.title)).toEqual([
      `${agent.name} wil de opdracht “npm run build” uitvoeren op je pc`,
      `${agent.name} wil C:/site/index.html wijzigen`,
      `${agent.name} wants to search the web for “isde subsidie warmtepomp 2027”`,
      `${agent.name} wants to use update_post from wp (title: Nieuw, id: 12)`,
    ]);
    expect(requested[0]!.explanation).toContain("(systeem wijzigen)");
    expect(requested[0]!.explanation).toContain("npm run build");
    expect(requested[2]!.explanation).toContain("(read). The program says: query: isde subsidie warmtepomp 2027");
    expect(requested.map((r) => r.explanation).join(" ")).not.toContain("{");
  });

  it("falls back to a native model when the CLI is unavailable", async () => {
    const driver = new FakeDriver(async () => ({ finish: "stop" }));
    driver.ok = false;
    const h = harness([say("native answer")], { drivers: [driver] });
    const run = await h.runtime.run({ agent: cliAgent({ model: { primary: "cli:fake", fallback: ["anthropic:test-model"] } }), input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.model).toBe("anthropic:test-model");
    expect(h.model.requests[0]?.choice).toEqual({ primary: "anthropic:test-model", fallback: [], pauseInsteadOfWeakerFallback: false });
    expect(driver.requests).toHaveLength(0);
  });

  it("treats a driver that does not answer available() in time as unavailable", async () => {
    const driver = new FakeDriver(async () => ({ finish: "stop" }));
    driver.availableDelayMs = 200;
    const h = harness([], { drivers: [driver], limits: { driverCheckTimeoutMs: 20 } });
    const run = await h.runtime.run({ agent: cliAgent(), input: "x" });
    expect(run.status).toBe("failed");
    expect(run.error).toContain("did not answer");
    expect(driver.requests).toHaveLength(0);
  });

  it("fails clearly when TeamBot's MCP access does not come in time", async () => {
    const pendingAccess = deferred<McpRunAccess>();
    let revoked = 0;
    const mcp = { issueRunAccess: () => pendingAccess.promise } as unknown as McpHub;
    const driver = new FakeDriver(async () => ({ finish: "stop" }));
    const h = harness([], { drivers: [driver], mcp, workdirFor: () => workdir(), limits: { mcpAccessTimeoutMs: 20 } });
    const run = await h.runtime.run({ agent: cliAgent(), input: "x" });
    expect(run.status).toBe("failed");
    expect(run.error).toContain("TeamBot's MCP server did not answer");
    pendingAccess.resolve({ revoke: () => void revoked++ } as McpRunAccess);
    await new Promise((r) => setTimeout(r, 0));
    expect(revoked).toBe(1);
  });

  it("does not start a CLI whose subscription window is used up: falls back, or pauses with usage-limit and retryAt", async () => {
    const driver = new FakeDriver(async () => ({ finish: "stop" }));
    driver.windows = [{ name: "5-hour", usedFraction: 1, resetsAt: "2026-12-09T18:00:00.000Z" }, { name: "weekly", usedFraction: 0.4 }];
    const h = harness([say("native")], { drivers: [driver] });
    const fellBack = await h.runtime.run({ agent: cliAgent({ model: { primary: "cli:fake", fallback: ["anthropic:test-model"] } }), input: "x" });
    expect(fellBack.model).toBe("anthropic:test-model");
    const paused = await h.runtime.run({ agent: cliAgent(), input: "x", task: makeTask() });
    expect(paused.status).toBe("paused");
    expect(paused.report).toMatchObject({ outcome: "paused", reason: "usage-limit", retryAt: "2026-12-09T18:00:00.000Z" });
    expect(driver.requests).toHaveLength(0);
  });

  it("pauses instead of a weaker fallback when the CLI is unavailable and the agent says so", async () => {
    const driver = new FakeDriver(async () => ({ finish: "stop" }));
    driver.ok = false;
    const h = harness([say("never")], { drivers: [driver] });
    const run = await h.runtime.run({ agent: cliAgent({ model: { primary: "cli:fake", fallback: ["anthropic:test-model"], pauseInsteadOfWeakerFallback: true } }), input: "x" });
    expect(run.status).toBe("paused");
    expect(run.report).toMatchObject({ outcome: "paused", reason: "paused-for-model" });
    expect(h.model.requests).toHaveLength(0);
  });

  it("runs a role: ref that routing resolves to a CLI through its driver", async () => {
    const driver = new FakeDriver(async () => ({ finish: "stop" }));
    const model = new ScriptedModel([]);
    model.roles.set("act", "cli:fake");
    const h = harness([], { models: model, drivers: [driver], workdirFor: () => workdir() });
    const run = await h.runtime.run({ agent: makeAgent({ model: { primary: "role:act" } }), input: "x" });
    expect(run.status).toBe("succeeded");
    expect(driver.requests).toHaveLength(1);
  });

  it("fails with the reason when no driver or fallback is available", async () => {
    const h = harness([]);
    const run = await h.runtime.run({ agent: cliAgent(), input: "x" });
    expect(run.status).toBe("failed");
    expect(run.error).toBe("No driver is installed for cli:fake");
  });

  it("pauses with usage-limit when the subscription limit is reached during a turn", async () => {
    const driver = new FakeDriver(async () => ({ finish: "limit", error: "5-hour window used up" }));
    const h = harness([], { drivers: [driver], workdirFor: () => workdir() });
    const run = await h.runtime.run({ agent: cliAgent(), input: "x" });
    expect(run.status).toBe("paused");
    expect(run.error).toBe("5-hour window used up");
    expect(run.report).toMatchObject({ outcome: "paused", reason: "usage-limit" });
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
    expect(run.report).toMatchObject({ outcome: "stuck", reason: "loop-detected" });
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
    const { run, done } = h.runtime.start({ agent: cliAgent(), input: "x" });
    await new Promise((r) => setTimeout(r, 10));
    await h.runtime.stop(run.id);
    expect((await done).status).toBe("stopped");
  });
});
