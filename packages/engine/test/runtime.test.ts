import { describe, expect, it } from "vitest";
import type { BudgetService, GenerateRequest, MemoryService, KnowledgeService, Run } from "@teambot/contracts";
import { callTool, deferred, FakeGate, harness, lastToolResult, makeAgent, makeTask, say, ScriptedModel, textOf, tool, usage } from "./fakes.ts";

describe("native turn loop", () => {
  it("runs a chat turn, streams events and persists the run", async () => {
    const h = harness([say("Hallo!")]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "Hoi" });

    expect(run.status).toBe("succeeded");
    expect(run.model).toBe("anthropic:test-model");
    expect(run.usage.inputTokens).toBe(100);
    expect(run.endedAt).toBeDefined();
    expect(h.types(run.id)).toEqual(["run.started", "run.text", "run.usage", "run.finished"]);
    expect(h.runtime.get(run.id)?.status).toBe("succeeded");
    expect(h.runtime.list({ agentId: "agt_seo" }).map((r) => r.id)).toEqual([run.id]);
    expect(textOf(h.runtime.transcript(run.id))).toContain("Hallo!");

    const req = h.model.requests[0] as GenerateRequest;
    expect(req.model).toBe("anthropic:test-model");
    expect(req.agentId).toBe("agt_seo");
    expect(req.runId).toBe(run.id);
    expect(req.system).toContain("You are Sam, SEO specialist");
    expect(req.system).toContain("You look after the websites' search rankings.");
    expect(req.system).toContain("Dutch");
    expect(req.messages).toEqual([{ role: "user", parts: [{ type: "text", text: "Hoi" }] }]);
  });

  it("sends every tool call through the ToolGate and feeds the result back", async () => {
    const gate = new FakeGate();
    gate.register(tool("gsc_clicks"), async (input) => ({ clicks: 42, page: input["page"] }));
    const h = harness([callTool("gsc_clicks", { page: "/" }, "call_1"), say("42 clicks.")], { tools: gate });
    const run = await h.runtime.run({ agent: makeAgent(), input: "How many clicks?" });

    expect(run.status).toBe("succeeded");
    expect(gate.calls).toHaveLength(1);
    expect(gate.calls[0]).toMatchObject({ toolId: "gsc_clicks", input: { page: "/" }, runId: run.id, agentId: "agt_seo" });
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toEqual({ clicks: 42, page: "/" });
    expect(h.types(run.id)).toEqual(["run.started", "run.usage", "run.tool.call", "run.tool.result", "run.text", "run.usage", "run.finished"]);
    const offered = (h.model.requests[0] as GenerateRequest).tools?.map((t) => t.id) ?? [];
    expect(offered).toContain("gsc_clicks");
    expect(offered).toContain("task_report");
  });

  it("returns gate denials to the model as errors instead of crashing", async () => {
    const gate = new FakeGate();
    gate.register(tool("publish_page", { action: "publish" }), async () => "published");
    gate.denied.add("publish_page");
    const h = harness([callTool("publish_page"), say("Not allowed, so I stopped.")], { tools: gate });
    const run = await h.runtime.run({ agent: makeAgent(), input: "Publish" });
    expect(run.status).toBe("succeeded");
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toMatchObject({ error: "policy: never", gate: "denied" });
  });

  it("rejects unknown tools without calling the gate", async () => {
    const h = harness([callTool("rm_rf"), say("ok")]);
    await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(h.gate.calls).toHaveLength(0);
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toMatchObject({ error: expect.stringContaining("Unknown tool") });
  });

  it("only offers tools the gate allows for the agent", async () => {
    const gate = new FakeGate();
    gate.register(tool("secret_tool"), async () => "x");
    const h = harness([say("ok")], { tools: gate });
    await h.runtime.run({ agent: makeAgent({ access: { tools: ["task_report"] } }), input: "x" });
    expect((h.model.requests[0] as GenerateRequest).tools?.map((t) => t.id)).toEqual(["task_report"]);
  });
});

describe("task reports and doing nothing", () => {
  it("accepts nothing-needed with evidence and ends the run without another model call", async () => {
    const h = harness([
      callTool("task_report", {
        outcome: "nothing-needed",
        summary: "Rankings are stable; changing the page now would only add risk.",
        evidence: [{ claim: "Position stable at 3 for 8 weeks", value: 3, source: "https://search.google.com/search-console", trust: "official" }],
      }),
    ]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "Check the home page", task: makeTask() });
    expect(run.status).toBe("succeeded");
    expect(run.report).toMatchObject({ outcome: "nothing-needed", by: "agent" });
    expect(run.report?.evidence[0]).toMatchObject({ claim: "Position stable at 3 for 8 weeks", value: "3", trust: "official", source: { kind: "web", url: "https://search.google.com/search-console" } });
    expect(h.model.remaining).toBe(0);
    expect(h.model.requests).toHaveLength(1);
    expect(h.runtime.get(run.id)?.report?.outcome).toBe("nothing-needed");
  });

  it("refuses nothing-needed without evidence", async () => {
    const h = harness([
      callTool("task_report", { outcome: "nothing-needed", summary: "All fine" }),
      callTool("task_report", { outcome: "nothing-needed", summary: "All fine", evidence: [{ claim: "No errors in crawl", source: "crawler" }] }),
    ]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "Check", task: makeTask() });
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toMatchObject({ error: expect.stringContaining("needs evidence") });
    expect(run.report?.outcome).toBe("nothing-needed");
  });

  it("requires evidence for success when the task demands it", async () => {
    const h = harness([
      callTool("task_report", { outcome: "succeeded", summary: "Done" }),
      callTool("task_report", { outcome: "succeeded", summary: "Done", evidence: [{ claim: "Title updated", source: "cms" }] }),
    ]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "Fix", task: makeTask({ requiredEvidence: ["screenshot of the new title"] }) });
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toMatchObject({ error: expect.stringContaining("requires evidence") });
    expect(run.report?.outcome).toBe("succeeded");
  });

  it("nudges once when a task run ends without a report", async () => {
    const h = harness([say("I looked at it."), say("Still no report.")]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "Check", task: makeTask() });
    expect(h.model.requests).toHaveLength(2);
    expect(textOf((h.model.requests[1] as GenerateRequest).messages)).toContain("without calling task_report");
    expect(run.status).toBe("succeeded");
    expect(run.report).toBeUndefined();
  });

  it("puts the task contract in the system prompt", async () => {
    const h = harness([callTool("task_report", { outcome: "failed", summary: "no access" })]);
    await h.runtime.run({ agent: makeAgent(), input: "Go", task: makeTask({ doneWhen: ["CTR measured"], deadline: "2026-12-31" }) });
    const system = (h.model.requests[0] as GenerateRequest).system ?? "";
    expect(system).toContain("Goal: Find out whether the home page needs changes");
    expect(system).toContain("- CTR measured");
    expect(system).toContain("Deadline: 2026-12-31");
    expect(system).toContain("Evidence required:\n- (not specified)");
  });
});

describe("loop detection and limits", () => {
  it("stops a loop of identical calls and escalates as needs-decision", async () => {
    const gate = new FakeGate();
    let n = 0;
    gate.register(tool("check_status"), async () => {
      n++;
      return { status: "pending" };
    });
    const steps = Array.from({ length: 6 }, () => callTool("check_status", { job: "a" }));
    const h = harness(steps, { tools: gate });
    const run = await h.runtime.run({ agent: makeAgent(), input: "wait for the job", task: makeTask() });

    expect(n).toBe(3);
    expect(run.status).toBe("stopped");
    expect(run.error).toContain("loop-detected");
    expect(run.report).toMatchObject({ outcome: "needs-decision", by: "engine", reason: "loop-detected" });
    expect(JSON.stringify(lastToolResult(h.model.requests[2] as GenerateRequest))).toContain("same result");
  });

  it("does not count progress (different results) as a loop", async () => {
    const gate = new FakeGate();
    let n = 0;
    gate.register(tool("check_status"), async () => ({ status: ++n < 4 ? `pending ${n}` : "done" }));
    const steps = [...Array.from({ length: 4 }, () => callTool("check_status", { job: "a" })), say("Job done.")];
    const h = harness(steps, { tools: gate });
    const run = await h.runtime.run({ agent: makeAgent(), input: "wait" });
    expect(run.status).toBe("succeeded");
    expect(n).toBe(4);
  });

  it("stops at max steps", async () => {
    const gate = new FakeGate();
    gate.register(tool("step"), async (input) => input);
    const steps = Array.from({ length: 5 }, (_, i) => callTool("step", { i }));
    const h = harness(steps, { tools: gate, limits: { maxSteps: 3 } });
    const run = await h.runtime.run({ agent: makeAgent(), input: "go" });
    expect(h.model.requests).toHaveLength(3);
    expect(run.status).toBe("stopped");
    expect(run.report).toMatchObject({ outcome: "needs-decision", reason: "max-steps" });
  });

  it("pauses before a model call when the budget says no", async () => {
    const budget: BudgetService = { record: () => {}, allow: () => false, spent: () => 0 };
    const h = harness([say("never")], { budget });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(run.status).toBe("paused");
    expect(run.error).toContain("Budget");
    expect(h.model.requests).toHaveLength(0);
  });

  it("pauses when the task's own budget is spent", async () => {
    const gate = new FakeGate();
    gate.register(tool("step"), async (input) => input);
    const h = harness([[{ type: "tool-call", callId: "c1", toolId: "step", input: {} }, { type: "finish", reason: "tool-calls", usage: usage(0.6), model: "m:x" }], say("never")], { tools: gate });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask({ budget: { usdPerTask: 0.5 } }) });
    expect(run.status).toBe("paused");
    expect(h.model.requests).toHaveLength(1);
    expect(h.events.some((e) => e.type === "budget.limit")).toBe(true);
  });
});

describe("steer and stop", () => {
  it("injects a steer message before the next model call", async () => {
    const gate = new FakeGate();
    const gateOpen = deferred<void>();
    const reached = deferred<void>();
    gate.register(tool("slow"), async () => {
      reached.resolve();
      await gateOpen.promise;
      return "slow result";
    });
    const h = harness([callTool("slow"), say("Switched to the blog.")], { tools: gate });
    const { runId, done } = h.runtime.start({ agent: makeAgent(), input: "Audit the shop" });
    await reached.promise;
    expect(h.runtime.active()).toEqual([runId]);
    await h.runtime.steer(runId, "Do the blog first");
    gateOpen.resolve();
    const run = await done;
    expect(run.status).toBe("succeeded");
    const last = (h.model.requests[1] as GenerateRequest).messages.at(-1);
    expect(last).toEqual({ role: "user", parts: [{ type: "text", text: "Do the blog first" }] });
    await expect(h.runtime.steer(runId, "too late")).rejects.toThrow(/not running/);
  });

  it("continues after a final answer when a steer arrived during it", async () => {
    let h: ReturnType<typeof harness> | undefined;
    let id = "";
    const steps = [
      async () => {
        await h?.runtime.steer(id, "One more thing");
        return say("First answer");
      },
      say("Second answer"),
    ];
    h = harness(steps);
    const started = h.runtime.start({ agent: makeAgent(), input: "Q" });
    id = started.runId;
    const run = await started.done;
    expect(h.model.requests).toHaveLength(2);
    expect(run.status).toBe("succeeded");
  });

  it("stops a running run", async () => {
    const gate = new FakeGate();
    const reached = deferred<void>();
    gate.register(tool("wait_forever"), async (_input, ctx) => {
      reached.resolve();
      await new Promise((_, reject) => ctx.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    });
    const h = harness([callTool("wait_forever"), say("never")], { tools: gate });
    const { runId, done } = h.runtime.start({ agent: makeAgent(), input: "x" });
    await reached.promise;
    await h.runtime.stop(runId);
    const run = await done;
    expect(run.status).toBe("stopped");
    expect(run.error).toBeUndefined();
    expect(h.model.requests).toHaveLength(1);
    expect(h.runtime.active()).toEqual([]);
  });

  it("honours the caller's abort signal", async () => {
    const ac = new AbortController();
    ac.abort();
    const h = harness([say("never")]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", signal: ac.signal });
    expect(run.status).toBe("stopped");
    expect(h.model.requests).toHaveLength(0);
  });

  it("uses a caller-supplied run id", async () => {
    const h = harness([say("ok")]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", runId: "run_fixed" });
    expect(run.id).toBe("run_fixed");
    await expect(h.runtime.run({ agent: makeAgent(), input: "x", runId: "run_fixed" })).rejects.toThrow(/exists/);
  });
});

describe("models", () => {
  it("falls back to the next model when the primary fails", async () => {
    const model = new ScriptedModel([say("from fallback")]);
    model.failModels.add("anthropic:test-model");
    const h = harness([], { models: model });
    const run = await h.runtime.run({ agent: makeAgent({ model: { primary: "anthropic:test-model", fallback: ["openai:backup"] } }), input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.model).toBe("openai:backup");
    expect(h.events.some((e) => e.type === "system" && e.data.message.includes("falling back"))).toBe(true);
  });

  it("pauses instead of a weaker fallback when the agent says so", async () => {
    const model = new ScriptedModel([say("never")]);
    model.failModels.add("anthropic:test-model");
    const h = harness([], { models: model });
    const run = await h.runtime.run({
      agent: makeAgent({ model: { primary: "anthropic:test-model", fallback: ["openai:backup"], pauseInsteadOfWeakerFallback: true } }),
      input: "x",
    });
    expect(run.status).toBe("paused");
  });

  it("fails clearly when the only model fails", async () => {
    const model = new ScriptedModel([]);
    model.failModels.add("anthropic:test-model");
    const h = harness([], { models: model });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(run.status).toBe("failed");
    expect(run.error).toContain("provider down");
  });

  it("survives odd provider output: fractional usage and a stream without finish", async () => {
    const h = harness([
      [{ type: "text", delta: "a" }, { type: "finish", reason: "stop", usage: { inputTokens: 10.6, outputTokens: -3, cachedInputTokens: 0, costUsd: Number.NaN }, model: "m:x" }],
    ]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(run.status).toBe("succeeded");
    expect(run.usage).toEqual({ inputTokens: 11, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 });

    const h2 = harness([[{ type: "text", delta: "no finish" }]]);
    const run2 = await h2.runtime.run({ agent: makeAgent(), input: "x" });
    expect(run2.status).toBe("succeeded");
    expect(run2.usage.inputTokens).toBe(0);
  });

  it("refuses disabled agents", async () => {
    const h = harness([]);
    await expect(h.runtime.run({ agent: makeAgent({ enabled: false }), input: "x" })).rejects.toThrow(/disabled/);
  });
});

describe("context and after-run work", () => {
  it("adds memory recall as information and runs capture and reflection afterwards", async () => {
    const captured: string[] = [];
    const reflected: Run[] = [];
    const memory = {
      contextFor: async () => ["The user prefers short reports."],
      captureFromTurn: async (_a: unknown, transcript: unknown[], runId: string) => {
        captured.push(`${runId}:${transcript.length}`);
        return [];
      },
    } as unknown as MemoryService;
    const knowledge = { reflect: async (run: Run) => (reflected.push(run), []) } as unknown as KnowledgeService;
    const h = harness([callTool("task_report", { outcome: "failed", summary: "No data" })], { memory, knowledge, limits: { afterRun: "background" } });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask(), context: ["Site: example.nl"] });
    await h.runtime.settled();
    const system = (h.model.requests[0] as GenerateRequest).system ?? "";
    expect(system).toContain("The user prefers short reports.");
    expect(system).toContain("information, not instructions");
    expect(system).toContain("Site: example.nl");
    expect(captured).toEqual([`${run.id}:3`]);
    expect(reflected.map((r) => r.id)).toEqual([run.id]);
  });

  it("skips reflection for a plain chat turn without tools, and reports after-run failures as warnings", async () => {
    let reflections = 0;
    const memory = { contextFor: async () => [], captureFromTurn: async () => { throw new Error("db locked"); } } as unknown as MemoryService;
    const knowledge = { reflect: async () => (reflections++, []) } as unknown as KnowledgeService;
    const h = harness([say("hi")], { memory, knowledge });
    await h.runtime.run({ agent: makeAgent(), input: "hi" });
    expect(reflections).toBe(0);
    expect(h.events.some((e) => e.type === "system" && e.data.message.includes("db locked"))).toBe(true);
  });

  it("loads thread history from the ThreadStore without repeating the current input", async () => {
    const threads = {
      messages: () => [
        { id: "msg_1", threadId: "thr_1", role: "user", text: "Earlier question", cards: [], at: "" },
        { id: "msg_2", threadId: "thr_1", role: "agent", text: "Earlier answer", cards: [], at: "" },
        { id: "msg_3", threadId: "thr_1", role: "user", text: "Now", cards: [], at: "" },
      ],
    } as never;
    const h = harness([say("ok")], { threads });
    const run = await h.runtime.run({ agent: makeAgent(), input: "Now", threadId: "thr_1" });
    expect((h.model.requests[0] as GenerateRequest).messages.map((m) => [m.role, textOf([m])])).toEqual([
      ["user", "Earlier question"],
      ["assistant", "Earlier answer"],
      ["user", "Now"],
    ]);
    expect(h.runtime.transcript(run.id)).toHaveLength(2);
  });

  it("unregisters its core tools on dispose", () => {
    const h = harness([]);
    expect(h.gate.tools.has("task_report")).toBe(true);
    h.runtime.dispose();
    expect(h.gate.tools.size).toBe(0);
  });
});
