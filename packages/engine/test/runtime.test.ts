import { describe, expect, it } from "vitest";
import { Run, systemClock, type BudgetService, type ChatMessage, type GenerateRequest, type KnowledgeService, type MemoryService } from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { RunStore } from "../src/run-store.ts";
import { inputAuthor } from "../src/state.ts";
import { callTool, deferred, FakeGate, FakeSkills, harness, lastToolResult, makeAgent, makeTask, modelError, say, ScriptedModel, textOf, tool, usage } from "./fakes.ts";

describe("native turn loop", () => {
  it("runs a chat turn, streams events and persists the run with its output", async () => {
    const h = harness([say("Hallo!")]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "Hoi" });

    expect(run.status).toBe("succeeded");
    expect(run.model).toBe("anthropic:test-model");
    expect(run.usage.inputTokens).toBe(100);
    expect(run.output).toBe("Hallo!");
    expect(run.report).toBeUndefined();
    expect(run.endedAt).toBeDefined();
    expect(h.types(run.id)).toEqual(["run.started", "run.text", "run.usage", "run.updated", "run.finished"]);
    expect(h.runtime.get(run.id)).toEqual(run);
    expect(h.runtime.list({ agentId: "agt_seo" }).map((r) => r.id)).toEqual([run.id]);
    expect(textOf(h.runtime.transcript(run.id))).toContain("Hallo!");

    const req = h.model.requests[0] as GenerateRequest;
    expect(req.choice).toEqual({ primary: "anthropic:test-model", fallback: [], pauseInsteadOfWeakerFallback: false });
    expect(req.model).toBeUndefined();
    expect(req.agentId).toBe("agt_seo");
    expect(req.runId).toBe(run.id);
    expect(req.system).toContain("You are Sam, SEO specialist");
    expect(req.system).toContain("You look after the websites' search rankings.");
    expect(req.system).toContain("Dutch");
    expect(req.system).toMatch(/Today is \d{4}-\d{2}-\d{2}\./);
    expect(req.messages).toEqual([{ role: "user", parts: [{ type: "text", text: "Hoi" }], author: "user" }]);
  });

  it("start() returns the persisted run at once and done after run.finished", async () => {
    const h = harness([say("ok")]);
    const { run, done } = h.runtime.start({ agent: makeAgent(), input: "x", task: makeTask() });
    expect(run.status).toBe("running");
    expect(run.taskId).toBe("tsk_1");
    expect(h.runtime.get(run.id)?.status).toBe("running");
    expect(h.types(run.id)).toEqual(["run.started"]);
    await done;
    expect(h.types(run.id).at(-1)).toBe("run.finished");
  });

  it("sends every tool call through the ToolGate and leaves run.tool.* to the gate", async () => {
    const gate = new FakeGate();
    gate.register(tool("gsc_clicks"), async (input) => ({ clicks: 42, page: input["page"] }));
    const h = harness([callTool("gsc_clicks", { page: "/" }, "call_1"), say("42 clicks.")], { tools: gate });
    const run = await h.runtime.run({ agent: makeAgent(), input: "How many clicks?", task: makeTask() });

    expect(gate.calls).toHaveLength(1);
    expect(gate.calls[0]).toMatchObject({ toolId: "gsc_clicks", input: { page: "/" }, runId: run.id, agentId: "agt_seo", taskId: "tsk_1" });
    const second = h.model.requests[1] as GenerateRequest;
    expect(lastToolResult(second)).toEqual({ clicks: 42, page: "/" });
    const ids = second.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-call" || p.type === "tool-result" ? [p.callId] : [])));
    expect(ids).toEqual([gate.calls[0]?.id, gate.calls[0]?.id]);
    expect(h.types(run.id)).not.toContain("run.tool.call");
    expect(h.types(run.id)).not.toContain("run.tool.result");
    const offered = (h.model.requests[0] as GenerateRequest).tools?.map((t) => t.id) ?? [];
    expect(offered).toContain("gsc_clicks");
    expect(offered).toContain("task_report");
    expect((h.model.requests[0] as GenerateRequest).taskId).toBe("tsk_1");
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

  it("sends a call to a tool it did not offer to the gate (refused and recorded there), and rejects malformed arguments itself", async () => {
    const gate = new FakeGate();
    let ran = 0;
    gate.register(tool("count"), async () => ++ran);
    const h = harness(
      [callTool("rm_rf"), [{ type: "tool-call", callId: "c1", toolId: "count", input: {}, invalid: true }, { type: "finish", reason: "tool-calls", usage: usage(), model: "m:x" }], say("ok")],
      { tools: gate },
    );
    await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(gate.calls.map((c) => c.toolId)).toEqual(["rm_rf"]);
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toMatchObject({ error: "unknown tool", gate: "denied" });
    expect(lastToolResult(h.model.requests[2] as GenerateRequest)).toMatchObject({ error: expect.stringContaining("not valid JSON") });
    expect(ran).toBe(0);
  });

  it("lets the gate refuse a forbidden tool the agent was not offered, so the attempt is on record", async () => {
    const gate = new FakeGate();
    let ran = 0;
    gate.register(tool("publish_page", { action: "publish" }), async () => ++ran);
    gate.denied.add("publish_page");
    const h = harness([callTool("publish_page"), say("Not allowed.")], { tools: gate });
    await h.runtime.run({ agent: makeAgent(), input: "Publish" });
    expect((h.model.requests[0] as GenerateRequest).tools?.map((t) => t.id)).not.toContain("publish_page");
    expect(gate.calls.map((c) => c.toolId)).toEqual(["publish_page"]);
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toMatchObject({ error: "policy: never", gate: "denied" });
    expect(ran).toBe(0);
  });

  it("offers only the tools the gate shows the agent (base platform tools always)", async () => {
    const gate = new FakeGate();
    gate.register(tool("secret_tool"), async () => "x");
    const h = harness([say("ok")], { tools: gate });
    await h.runtime.run({ agent: makeAgent({ access: { tools: [] } }), input: "x", task: makeTask() });
    expect((h.model.requests[0] as GenerateRequest).tools?.map((t) => t.id).sort()).toEqual(["ask_user", "task_report"]);
  });

  it("registers task_report and ask_user as internal platform tools", () => {
    const h = harness([]);
    expect(h.gate.tools.get("task_report")?.d).toMatchObject({ action: "internal", source: "core", capabilities: [] });
    expect(h.gate.tools.get("ask_user")?.d).toMatchObject({ action: "internal" });
    expect([...h.gate.tools.keys()].sort()).toEqual(["ask_user", "task_report"]);
  });

  it("runs consecutive read-only calls of one step at the same time, writes one after another", async () => {
    const gate = new FakeGate();
    const log: string[] = [];
    const both = deferred<void>();
    let started = 0;
    const reader = (name: string) => async () => {
      log.push(`start ${name}`);
      if (++started === 2) both.resolve();
      await both.promise;
      log.push(`end ${name}`);
      return name;
    };
    gate.register(tool("read_a"), reader("a"));
    gate.register(tool("read_b"), reader("b"));
    gate.register(tool("write_c", { action: "write" }), async () => (log.push("c"), "c"));
    const h = harness(
      [
        [
          { type: "tool-call", callId: "1", toolId: "read_a", input: {} },
          { type: "tool-call", callId: "2", toolId: "read_b", input: {} },
          { type: "tool-call", callId: "3", toolId: "write_c", input: {} },
          { type: "finish", reason: "tool-calls", usage: usage(), model: "m:x" },
        ],
        say("done"),
      ],
      { tools: gate },
    );
    await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(log).toEqual(["start a", "start b", "end a", "end b", "c"]);
    const results = (h.model.requests[1] as GenerateRequest).messages.at(-1)?.parts.map((p) => (p.type === "tool-result" ? p.output : undefined));
    expect(results).toEqual(["a", "b", "c"]);
  });

  it("runs calls one after another when parallelToolCalls is 1", async () => {
    const gate = new FakeGate();
    const log: string[] = [];
    gate.register(tool("read_a"), async () => (log.push("a"), await Promise.resolve(), log.push("a done"), "a"));
    gate.register(tool("read_b"), async () => (log.push("b"), "b"));
    const h = harness([[...callTool("read_a").slice(0, 1), ...callTool("read_b")], say("ok")], { tools: gate, limits: { parallelToolCalls: 1 } });
    await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(log).toEqual(["a", "a done", "b"]);
  });
});

describe("persistence", () => {
  it("saves usage and model after every step and publishes them as run.updated", async () => {
    const gate = new FakeGate();
    const seen: number[] = [];
    let h: ReturnType<typeof harness> | undefined;
    gate.register(tool("probe"), async (_i, tctx) => {
      seen.push(h?.runtime.list({ agentId: "agt_seo" }).find((r) => r.id === tctx.runId)?.usage.inputTokens ?? -1);
      return "ok";
    });
    h = harness([callTool("probe"), say("done")], { tools: gate });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(seen).toEqual([100]);
    const updates = h.events.filter((e) => e.type === "run.updated" && e.runId === run.id);
    expect(updates.map((e) => (e.type === "run.updated" ? e.data.usage.inputTokens : 0))).toEqual([100, 200]);
  });

  it("lists runs newest first with filters and a limit, from indexed columns", async () => {
    let t = Date.parse("2026-12-01T10:00:00.000Z");
    const now = () => new Date((t += 1000));
    const h = harness([say("1"), say("2"), say("3")], { now });
    const a = await h.runtime.run({ agent: makeAgent(), input: "x" });
    const b = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    const c = await h.runtime.run({ agent: makeAgent({ id: "agt_other", slug: "other" }), input: "x" });
    expect(h.runtime.list().map((r) => r.id)).toEqual([c.id, b.id, a.id]);
    expect(h.runtime.list({ limit: 2 }).map((r) => r.id)).toEqual([c.id, b.id]);
    expect(h.runtime.list({ agentId: "agt_seo" }).map((r) => r.id)).toEqual([b.id, a.id]);
    expect(h.runtime.list({ taskId: "tsk_1" }).map((r) => r.id)).toEqual([b.id]);
    expect(h.runtime.list({ status: ["running"] })).toEqual([]);
    expect(h.runtime.list({ status: [] })).toEqual([]);
    expect(a.startedAt).toBe("2026-12-01T10:00:01.000Z");
    const plan = h.db.all<{ detail: string }>("EXPLAIN QUERY PLAN SELECT json FROM runs WHERE agent_id = ? ORDER BY started_at DESC LIMIT 5", ["agt_seo"]);
    expect(plan.map((p) => p.detail).join(" ")).toContain("runs_agent");
  });

  it("recover() marks runs that were running when the process ended as failed / interrupted", async () => {
    const db = Db.memory();
    const bus = new EventLog(db);
    const first = harness([], { db, bus });
    const gate = new FakeGate();
    const reached = deferred<void>();
    gate.register(tool("hang"), async () => {
      reached.resolve();
      return new Promise(() => {});
    });
    const crashed = harness([callTool("hang")], { db, bus, tools: gate });
    const { run } = crashed.runtime.start({ agent: makeAgent(), input: "x", task: makeTask() });
    await reached.promise;
    expect(first.runtime.get(run.id)?.status).toBe("running");

    const waiting = { ...run, id: "run_waiting", status: "waiting-approval" as const, startedAt: "2020-01-01T00:00:00.000Z" };
    new RunStore(db, systemClock).putRun(waiting);

    const restarted = harness([], { db, bus });
    const recovered = restarted.runtime.recover();
    expect(recovered.map((r) => r.id)).toEqual([run.id, "run_waiting"]);
    expect(restarted.runtime.get("run_waiting")).toMatchObject({ status: "failed", report: { reason: "interrupted" } });
    const after = restarted.runtime.get(run.id);
    expect(after).toMatchObject({ status: "failed", report: { by: "engine", reason: "interrupted", outcome: "stuck" } });
    expect(after?.endedAt).toBeDefined();
    expect(restarted.events.some((e) => e.type === "run.finished" && e.runId === run.id)).toBe(true);
    expect(restarted.runtime.recover()).toEqual([]);
  });

  it("close() stops active runs, waits for them and then unregisters its tools", async () => {
    const gate = new FakeGate();
    const reached = deferred<void>();
    gate.register(tool("wait_forever"), async (_input, ctx) => {
      reached.resolve();
      await new Promise((_, reject) => ctx.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    });
    const h = harness([callTool("wait_forever"), say("never")], { tools: gate });
    const { done } = h.runtime.start({ agent: makeAgent(), input: "x" });
    await reached.promise;
    await h.runtime.close();
    expect((await done).status).toBe("stopped");
    expect(gate.tools.has("task_report")).toBe(false);
    expect(h.runtime.active()).toEqual([]);
    expect(() => h.runtime.start({ agent: makeAgent(), input: "x" })).toThrow(/shutting down/);
  });

  it("uses the injected clock for stored times", async () => {
    const fixed = new Date("2027-01-02T03:04:05.000Z");
    const h = harness([say("ok")], { now: () => fixed });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(run.startedAt).toBe(fixed.toISOString());
    expect(run.endedAt).toBe(fixed.toISOString());
    expect((h.model.requests[0] as GenerateRequest).system).toContain(`Today is ${fixed.toLocaleDateString("sv-SE")}.`);
  });
});

describe("loop detection and limits", () => {
  it("stops a loop of identical calls; the task goes up the stuck ladder", async () => {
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
    expect(run.error).toMatch(/^Stopped: .* was called \d+ times with the same input/);
    expect(run.report).toMatchObject({ outcome: "stuck", by: "engine", reason: "loop-detected" });
    expect(JSON.stringify(lastToolResult(h.model.requests[2] as GenerateRequest))).toContain("same result");
  });

  it("stops polling with the same input at the 6th call even when results change", async () => {
    const gate = new FakeGate();
    let n = 0;
    gate.register(tool("poll"), async () => ({ tick: ++n }));
    const h = harness(Array.from({ length: 8 }, () => callTool("poll", { job: "a" })), { tools: gate });
    const run = await h.runtime.run({ agent: makeAgent(), input: "poll" });
    expect(n).toBe(5);
    expect(run.report).toMatchObject({ outcome: "stuck", reason: "loop-detected" });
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
    expect(run.report).toMatchObject({ outcome: "stuck", reason: "max-steps" });
  });

  it("pauses before a model call when the budget says no", async () => {
    const budget: BudgetService = { record: () => {}, allow: () => false, spent: () => 0, usage: () => ({ usd: 0, tokens: 0, subscriptionTokens: 0, turns: 0 }) };
    const h = harness([say("never")], { budget });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(run.status).toBe("paused");
    expect(run.report).toMatchObject({ outcome: "paused", reason: "budget-exceeded", by: "engine" });
    expect(h.model.requests).toHaveLength(0);
  });

  it("pauses when the task's own budget is spent, without publishing budget.limit (BudgetService does)", async () => {
    const gate = new FakeGate();
    gate.register(tool("step"), async (input) => input);
    const h = harness([[{ type: "tool-call", callId: "c1", toolId: "step", input: {} }, { type: "finish", reason: "tool-calls", usage: usage(0.6), model: "m:x" }], say("never")], { tools: gate });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask({ budget: { usdPerTask: 0.5 } }) });
    expect(run.status).toBe("paused");
    expect(run.report).toMatchObject({ outcome: "paused", reason: "budget-exceeded" });
    expect(h.model.requests).toHaveLength(1);
    expect(h.events.some((e) => e.type === "budget.limit")).toBe(false);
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
    const { run: started, done } = h.runtime.start({ agent: makeAgent(), input: "Audit the shop" });
    await reached.promise;
    expect(h.runtime.active()).toEqual([started.id]);
    await h.runtime.steer(started.id, "Do the blog first");
    gateOpen.resolve();
    const run = await done;
    expect(run.status).toBe("succeeded");
    const last = (h.model.requests[1] as GenerateRequest).messages.at(-1);
    expect(last).toEqual({ role: "user", parts: [{ type: "text", text: "Do the blog first" }], author: "user" });
    await expect(h.runtime.steer(started.id, "too late")).rejects.toMatchObject({ code: "run-not-running", status: 409 });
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
    id = started.run.id;
    const run = await started.done;
    expect(h.model.requests).toHaveLength(2);
    expect(run.output).toBe("Second answer");
  });

  it("stops a running task run; the report says the work is paused", async () => {
    const gate = new FakeGate();
    const reached = deferred<void>();
    gate.register(tool("wait_forever"), async (_input, ctx) => {
      reached.resolve();
      await new Promise((_, reject) => ctx.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    });
    const h = harness([callTool("wait_forever"), say("never")], { tools: gate });
    const { run: started, done } = h.runtime.start({ agent: makeAgent(), input: "x", task: makeTask() });
    await reached.promise;
    await h.runtime.stop(started.id);
    const run = await done;
    expect(run.status).toBe("stopped");
    expect(run.error).toBeUndefined();
    expect(run.report).toMatchObject({ outcome: "paused", by: "engine" });
    expect(h.model.requests).toHaveLength(1);
    expect(h.runtime.active()).toEqual([]);
    await h.runtime.stop(started.id);
    await expect(h.runtime.stop("run_unknown")).rejects.toMatchObject({ code: "run-not-found", status: 404 });
  });

  it("fails at once when no model is configured, before skill routing and memory recall", async () => {
    const skills = new FakeSkills();
    let offers = 0;
    skills.offer = () => (offers++, new Promise(() => {}));
    let recalls = 0;
    const memory = { contextFor: () => (recalls++, new Promise(() => {})), captureFromTurn: async () => [] } as unknown as MemoryService;
    const h = harness([say("never")], { skills, memory });
    const run = await h.runtime.run({ agent: makeAgent({ model: { primary: "role:act" } }), input: "Hallo", task: makeTask() });
    expect(run.status).toBe("failed");
    expect(run.error).toContain("role:act");
    expect([offers, recalls, h.model.requests.length]).toEqual([0, 0, 0]);
  });

  it("a stop ends the run while the prompt is still being prepared, and the late preparation loads nothing", async () => {
    const skills = new FakeSkills();
    skills.add("seo-audit", "Audit steps.", ["seo"]);
    const offered = deferred<void>();
    const offer = deferred<{ required: string[]; fixed: string[]; suggested: [] }>();
    skills.offer = () => (offered.resolve(), offer.promise);
    const h = harness([say("never")], { skills });
    const { run: started, done } = h.runtime.start({ agent: makeAgent(), input: "x", task: makeTask({ type: "seo" }) });
    await offered.promise;
    await h.runtime.stop(started.id);
    const run = await done;
    expect(run.status).toBe("stopped");
    expect(run.report).toMatchObject({ outcome: "paused", by: "engine" });
    offer.resolve({ required: ["seo-audit"], fixed: [], suggested: [] });
    await new Promise((r) => setTimeout(r, 10));
    expect(skills.loads).toEqual([]);
    expect(h.model.requests).toEqual([]);
    expect(h.types(run.id).filter((t) => t === "run.skill.loaded")).toEqual([]);
  });

  it("honours the caller's abort signal", async () => {
    const ac = new AbortController();
    ac.abort();
    const h = harness([say("never")]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", signal: ac.signal });
    expect(run.status).toBe("stopped");
    expect(h.model.requests).toHaveLength(0);
  });

  it("refuses disabled agents with a 409", () => {
    const h = harness([]);
    expect(() => h.runtime.start({ agent: makeAgent({ enabled: false }), input: "x" })).toThrow(expect.objectContaining({ code: "agent-disabled", status: 409 }));
  });
});

describe("models", () => {
  it("hands the agent's whole ModelChoice to the gateway (fallbacks are the gateway's)", async () => {
    const h = harness([say("ok")]);
    await h.runtime.run({ agent: makeAgent({ model: { primary: "anthropic:test-model", fallback: ["openai:backup"], pauseInsteadOfWeakerFallback: true } }), input: "x" });
    expect((h.model.requests[0] as GenerateRequest).choice).toEqual({ primary: "anthropic:test-model", fallback: ["openai:backup"], pauseInsteadOfWeakerFallback: true });
  });

  it("pauses with retryAt when the gateway says paused-for-model", async () => {
    const h = harness([modelError("paused-for-model", { retryAt: "2026-12-10T08:00:00.000Z" })]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    expect(run.status).toBe("paused");
    expect(run.report).toMatchObject({ outcome: "paused", reason: "paused-for-model", retryAt: "2026-12-10T08:00:00.000Z", by: "engine" });
  });

  it("pauses when the gateway refuses the call for budget", async () => {
    const h = harness([modelError("budget-exceeded")]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(run.status).toBe("paused");
    expect(run.report).toMatchObject({ outcome: "paused", reason: "budget-exceeded" });
  });

  it("fails clearly on other model errors; a task run still ends with a report", async () => {
    const h = harness([modelError("model-unavailable")]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    expect(run.status).toBe("failed");
    expect(run.error).toContain("No model is available");
    expect(run.report).toMatchObject({ outcome: "stuck", by: "engine" });
  });

  it("keeps role: refs for the gateway when routing resolves them to an API model", async () => {
    const model = new ScriptedModel([say("ok")]);
    model.roles.set("act", "anthropic:test-model");
    const h = harness([], { models: model });
    await h.runtime.run({ agent: makeAgent({ model: { primary: "role:act" } }), input: "x" });
    expect((model.requests[0] as GenerateRequest).choice?.primary).toBe("role:act");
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
});

describe("context, continuation and after-run work", () => {
  it("adds memory recall per session and runs capture, reflection and the skill outcome afterwards", async () => {
    const captured: string[] = [];
    const reflected: Run[] = [];
    const recallOpts: unknown[] = [];
    const memory = {
      contextFor: async (_a: unknown, _q: string, opts: unknown) => (recallOpts.push(opts), ["The user prefers short reports."]),
      captureFromTurn: async (_a: unknown, transcript: unknown[], runId: string) => {
        captured.push(`${runId}:${transcript.length}`);
        return [];
      },
    } as unknown as MemoryService;
    const knowledge = { reflect: async (run: Run) => (reflected.push(run), []) } as unknown as KnowledgeService;
    const skills = new FakeSkills();
    const h = harness([callTool("task_report", { outcome: "failed", summary: "No data" })], { memory, knowledge, skills, limits: { afterRun: "background" } });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask(), context: ["Site: example.nl"] });
    await h.runtime.settled();
    const system = (h.model.requests[0] as GenerateRequest).system ?? "";
    expect(system).toContain("The user prefers short reports.");
    expect(system).toContain("information, not instructions");
    expect(system).toContain("Site: example.nl");
    expect(recallOpts).toEqual([{ maxTokens: 1500, sessionId: "tsk_1" }]);
    expect(captured).toEqual([`${run.id}:3`]);
    expect(reflected.map((r) => r.id)).toEqual([run.id]);
    expect(skills.outcomes).toEqual([{ runId: run.id, outcome: "failed" }]);
  });

  it("marks who wrote each user message: the person in a chat, the task's creator for its brief, the engine for its notes", async () => {
    const transcripts: ChatMessage[][] = [];
    const memory = {
      contextFor: async () => [],
      captureFromTurn: async (_a: unknown, transcript: ChatMessage[]) => (transcripts.push(transcript), []),
    } as unknown as MemoryService;
    const h = harness([say("Done, no report."), say("Still no report."), say("Hoi!")], { memory });
    await h.runtime.run({ agent: makeAgent(), input: "Check the ISDE page", task: makeTask({ createdBy: "agt_chief" }) });
    await h.runtime.run({ agent: makeAgent(), input: "Hoi", threadId: "thr_1" });
    const authors = (t: ChatMessage[]) => t.filter((m) => m.role === "user").map((m) => m.author);
    expect(authors(transcripts[0]!)).toEqual(["agent:agt_chief", "system:engine"]);
    expect(authors(transcripts[1]!)).toEqual(["user"]);
    expect(inputAuthor(makeTask({ createdBy: "user" }))).toBe("user");
    expect(inputAuthor(makeTask({ createdBy: "rtn_weekly" }))).toBe("system:rtn_weekly");
  });

  it("skips reflection for chat turns, records the skill outcome as stopped without a report, and reports after-run failures as warnings", async () => {
    let reflections = 0;
    const memory = { contextFor: async () => [], captureFromTurn: async () => { throw new Error("db locked"); } } as unknown as MemoryService;
    const knowledge = { reflect: async () => (reflections++, []) } as unknown as KnowledgeService;
    const skills = new FakeSkills();
    const h = harness([say("hi")], { memory, knowledge, skills });
    const run = await h.runtime.run({ agent: makeAgent(), input: "hi", threadId: "thr_1" });
    expect(reflections).toBe(0);
    expect(skills.outcomes).toEqual([{ runId: run.id, outcome: "stopped" }]);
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

  it("continues a task from the run that asked the user: the new run sees the earlier transcript", async () => {
    const gate = new FakeGate();
    gate.register(tool("gsc_clicks"), async () => ({ clicks: 3 }));
    const h = harness(
      [callTool("gsc_clicks"), callTool("ask_user", { question: "Which domain should I check?" }), callTool("task_report", { outcome: "nothing-needed", summary: "Stable", evidence: [{ claim: "3 clicks", source: "https://x.nl" }] })],
      { tools: gate },
    );
    const first = await h.runtime.run({ agent: makeAgent(), input: "Check the site", task: makeTask() });
    expect(first.status).toBe("paused");
    const second = await h.runtime.run({ agent: makeAgent(), input: "Use b.nl", task: makeTask() });
    expect(second.status).toBe("succeeded");
    const messages = (h.model.requests[2] as GenerateRequest).messages;
    expect(textOf(messages)).toContain("Check the site");
    expect(messages.some((m) => m.parts.some((p) => p.type === "tool-call" && p.toolId === "ask_user"))).toBe(true);
    expect(messages.at(-1)).toEqual({ role: "user", parts: [{ type: "text", text: "Use b.nl" }], author: "user" });
    expect(h.runtime.transcript(second.id)[0]).toEqual({ role: "user", parts: [{ type: "text", text: "Use b.nl" }], author: "user" });
  });

  it("starts fresh after a run that ended stuck", async () => {
    const h = harness([say("thinking"), say("still thinking"), say("new start")]);
    await h.runtime.run({ agent: makeAgent(), input: "first", task: makeTask() });
    await h.runtime.run({ agent: makeAgent(), input: "second", task: makeTask() });
    expect((h.model.requests[2] as GenerateRequest).messages).toEqual([{ role: "user", parts: [{ type: "text", text: "second" }], author: "user" }]);
  });

  it("compacts old tool outputs when the conversation outgrows the context budget; the transcript keeps them", async () => {
    const gate = new FakeGate();
    let n = 0;
    gate.register(tool("dump"), async () => `${++n}:${"x".repeat(3000)}`);
    const steps = [callTool("dump", { i: 1 }), callTool("dump", { i: 2 }), callTool("dump", { i: 3 }), say("done")];
    const h = harness(steps, { tools: gate, limits: { maxContextChars: 5000, keepRecentToolResults: 1 } });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x" });
    const last = h.model.requests[3] as GenerateRequest;
    const outputs = last.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-result" ? [String(p.output)] : [])));
    expect(outputs[0]).toContain("[elided: earlier output of dump");
    expect(outputs[2]).toMatch(/^3:x{3000}$/);
    const stored = h.runtime.transcript(run.id).flatMap((m) => m.parts.flatMap((p) => (p.type === "tool-result" ? [String(p.output)] : [])));
    expect(stored[0]).toMatch(/^1:x{3000}$/);
    expect(h.events.filter((e) => e.type === "system" && e.data.message.includes("compacted"))).toHaveLength(1);
  });
});
