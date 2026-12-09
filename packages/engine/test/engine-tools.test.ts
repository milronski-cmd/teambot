import { describe, expect, it } from "vitest";
import { nowIso, type Approval, type ApprovalService, type GenerateRequest } from "@teambot/contracts";
import { callTool, deferred, FakeGate, harness, lastCallId, lastToolResult, makeAgent, makeTask, say, tool } from "./fakes.ts";

const official = { claim: "CTR 1.2% vs 4% average for position 3", source: "https://search.google.com/search-console", trust: "official" };

describe("task_report", () => {
  it("accepts nothing-needed with evidence and ends the run without another model call", async () => {
    const h = harness([
      callTool("task_report", {
        outcome: "nothing-needed",
        summary: "Rankings are stable; changing the page now would only add risk.",
        evidence: [{ claim: "Position stable at 3 for 8 weeks", value: 3, source: "https://search.google.com/search-console", trust: "official" }],
        findings: ["Position 3 since October"],
        followUps: [{ title: "Check again", at: "2027-01-15" }],
      }),
    ]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "Check the home page", task: makeTask() });
    expect(run.status).toBe("succeeded");
    expect(run.report).toMatchObject({ outcome: "nothing-needed", by: "agent", findings: ["Position 3 since October"], followUps: [{ title: "Check again", at: "2027-01-15" }], subtasks: [], plan: [] });
    expect(run.report?.evidence[0]).toMatchObject({ claim: "Position stable at 3 for 8 weeks", value: "3", trust: "official", source: { kind: "web", url: "https://search.google.com/search-console" } });
    expect(h.model.requests).toHaveLength(1);
    expect(h.runtime.get(run.id)?.report?.outcome).toBe("nothing-needed");
  });

  it("turns a callId source into tool evidence stamped by the gate, and downgrades unknown tool refs to agent", async () => {
    const gate = new FakeGate();
    gate.register(tool("gsc_position"), async () => ({ position: 3 }));
    let callId = "";
    const h = harness(
      [
        callTool("gsc_position", { page: "/" }),
        (req: GenerateRequest) => {
          callId = lastCallId(req) ?? "";
          return callTool("task_report", {
            outcome: "nothing-needed",
            summary: "Stable",
            evidence: [
              { claim: "Position 3", source: callId },
              { claim: "No crawl errors", source: "crawler", sourceKind: "tool" },
              { claim: "Owner wants no changes before January", source: "chat", sourceKind: "user" },
            ],
          });
        },
      ],
      { tools: gate, now: () => new Date("2026-12-09T12:00:00.000Z") },
    );
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    const [byTool, unknown, byUser] = run.report?.evidence ?? [];
    expect(callId).toBe(gate.calls[0]?.id);
    expect(byTool?.source).toEqual({ kind: "tool", ref: callId, title: "gsc_position", at: gate.calls[0]?.at });
    expect(unknown?.source).toEqual({ kind: "agent", ref: "crawler", at: "2026-12-09T12:00:00.000Z" });
    expect(byUser?.source).toMatchObject({ kind: "user", ref: "chat" });
  });

  it("takes evidence in the council tools' object form too, with the same verification", async () => {
    const gate = new FakeGate();
    gate.register(tool("gsc_position"), async () => ({ position: 3 }));
    let callId = "";
    const h = harness(
      [
        callTool("gsc_position", { page: "/" }),
        (req: GenerateRequest) => {
          callId = lastCallId(req) ?? "";
          return callTool("task_report", {
            outcome: "nothing-needed",
            summary: "Stable",
            evidence: [
              { claim: "Position 3", value: 3, source: { kind: "tool", ref: callId, title: "Search Console", at: "2020-01-01T00:00:00.000Z" }, trust: "official" },
              { claim: "No crawl errors", source: { kind: "tool", ref: "tcl_never_made", title: "crawler" }, trust: "official" },
              { claim: "Docs say so", source: { kind: "web", url: "https://developers.google.com/search" }, trust: "official" },
            ],
          });
        },
      ],
      { tools: gate, now: () => new Date("2026-12-09T12:00:00.000Z") },
    );
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    const [byTool, unknown, byWeb] = run.report?.evidence ?? [];
    expect(byTool).toEqual({ claim: "Position 3", value: "3", trust: "official", source: { kind: "tool", ref: callId, title: "Search Console", at: gate.calls[0]?.at } });
    expect(unknown).toEqual({ claim: "No crawl errors", trust: "unverified", source: { kind: "agent", ref: "tcl_never_made", title: "crawler", at: "2026-12-09T12:00:00.000Z" } });
    expect(byWeb?.source).toEqual({ kind: "web", url: "https://developers.google.com/search", at: "2026-12-09T12:00:00.000Z" });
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

  it("refuses once a report with fewer evidence items than the task requires, listing them", async () => {
    const h = harness([
      callTool("task_report", { outcome: "succeeded", summary: "Done", evidence: [{ claim: "Title updated", source: "cms" }] }),
      callTool("task_report", { outcome: "succeeded", summary: "Done", evidence: [{ claim: "Title updated", source: "cms" }] }),
    ]);
    const task = makeTask({ requiredEvidence: ["screenshot of the new title", "CTR before the change"] });
    const run = await h.runtime.run({ agent: makeAgent(), input: "Fix", task });
    const refusal = JSON.stringify(lastToolResult(h.model.requests[1] as GenerateRequest));
    expect(refusal).toContain("requires 2 piece(s) of evidence and the report has 1");
    expect(refusal).toContain("screenshot of the new title");
    expect(refusal).toContain("CTR before the change");
    expect(run.report).toMatchObject({ outcome: "succeeded", by: "agent" });
    expect(h.model.requests).toHaveLength(2);
  });

  it("does not ask evidence for outcomes that claim no result", async () => {
    const h = harness([callTool("task_report", { outcome: "needs-decision", summary: "Two options, need the owner" })]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "Fix", task: makeTask({ requiredEvidence: ["screenshot"] }) });
    expect(run.report).toMatchObject({ outcome: "needs-decision" });
  });

  it("delegates with subtasks: SubtaskSpecs with defaults; mayContact and self-delegation are enforced", async () => {
    const h = harness([
      callTool("task_report", { outcome: "delegate", summary: "Split", subtasks: [{ agent: "finance", title: "t", goal: "g" }] }),
      callTool("task_report", { outcome: "delegate", summary: "Split", subtasks: [{ agent: "seo", title: "t", goal: "g" }] }),
      callTool("task_report", { outcome: "delegate", summary: "Split" }),
      callTool("task_report", { outcome: "succeeded", summary: "x", subtasks: [{ agent: "content", title: "t", goal: "g" }] }),
      callTool("task_report", { outcome: "delegate", summary: "Split", plan: ["content rewrites", "I combine"], subtasks: [{ agent: "content", title: "Rewrite intro", goal: "Shorter intro", doneWhen: ["under 80 words"] }] }),
    ]);
    const agent = makeAgent({ access: { tools: ["*"], mayContact: { agents: ["content", "seo"], user: true, external: false } } });
    const run = await h.runtime.run({ agent, input: "x", task: makeTask() });
    const result = (i: number) => JSON.stringify(lastToolResult(h.model.requests[i] as GenerateRequest));
    expect(result(1)).toContain("may not hand work to finance");
    expect(result(2)).toContain("cannot delegate to itself");
    expect(result(3)).toContain("needs at least one subtask");
    expect(result(4)).toContain("only used with outcome");
    expect(run.report).toMatchObject({
      outcome: "delegate",
      plan: ["content rewrites", "I combine"],
      subtasks: [{ agent: "content", title: "Rewrite intro", goal: "Shorter intro", context: "", doneWhen: ["under 80 words"], requiredEvidence: [], claims: [] }],
    });
  });

  it("accepts stuck from the agent", async () => {
    const h = harness([
      [
        { type: "tool-call", callId: "a", toolId: "task_report", input: { outcome: "stuck", summary: "Tried the API twice; it returns 403" } },
        { type: "finish", reason: "tool-calls", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: 0 }, model: "m:x" },
      ],
    ]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    expect(run.report).toMatchObject({ outcome: "stuck", by: "agent" });
  });

  it("nudges once when a task run ends without a report, then reports no-report itself", async () => {
    const h = harness([say("I looked at it."), say("Still no report.")]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "Check", task: makeTask() });
    expect(h.model.requests).toHaveLength(2);
    expect((h.model.requests[1] as GenerateRequest).messages.at(-1)?.parts[0]).toMatchObject({ text: expect.stringContaining("without calling task_report") });
    expect(run.status).toBe("succeeded");
    expect(run.report).toMatchObject({ outcome: "stuck", reason: "no-report", by: "engine", summary: "Still no report." });
    expect(run.output).toBe("Still no report.");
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

describe("ask_user", () => {
  it("ends a task turn: run paused, report ask-user with the question, no further model calls", async () => {
    const h = harness([callTool("ask_user", { question: "May I spend 20 euro on ads?", options: ["yes", "no"] }), say("never")]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    expect(run.status).toBe("paused");
    expect(run.report).toMatchObject({ outcome: "ask-user", by: "agent", summary: "May I spend 20 euro on ads?", question: { text: "May I spend 20 euro on ads?", options: ["yes", "no"] } });
    expect(h.model.requests).toHaveLength(1);
  });

  it("in a chat run the question is the reply text", async () => {
    const h = harness([[{ type: "text", delta: "Let me check first." }, ...callTool("ask_user", { question: "Which domain?", options: ["a.nl", "b.nl"] })]]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(run.status).toBe("paused");
    expect(run.output).toBe("Which domain?\n- a.nl\n- b.nl");
  });

  it("refuses when the agent may not contact the user", async () => {
    const h = harness([callTool("ask_user", { question: "Anything?" }), say("ok")]);
    await h.runtime.run({ agent: makeAgent({ access: { tools: ["*"], mayContact: { agents: ["*"], user: false, external: false } } }), input: "x" });
    expect(JSON.stringify(lastToolResult(h.model.requests[1] as GenerateRequest))).toContain("may not contact the user");
  });
});

describe("change proposals", () => {
  it("adds a required changeProposalId to requiresChangeProposal tools and moves it onto the ToolCall", async () => {
    const gate = new FakeGate();
    gate.register(tool("cms_update_title", { action: "write", requiresChangeProposal: true, inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } }), async () => ({ updated: true }));
    const h = harness([callTool("cms_update_title", { title: "New", changeProposalId: "chg_1" }), say("done")], { tools: gate });
    await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    const spec = (h.model.requests[0] as GenerateRequest).tools?.find((t) => t.id === "cms_update_title");
    expect((spec?.inputSchema["required"] as string[]).sort()).toEqual(["changeProposalId", "title"]);
    expect(gate.calls[0]?.changeProposalId).toBe("chg_1");
    expect(gate.calls[0]?.input).toEqual({ title: "New" });
  });
});

describe("approvals", () => {
  function waitingApprovals(decide: (id: string) => Approval | Promise<Approval>) {
    const waits: string[] = [];
    const approvals = { waitFor: async (id: string) => (waits.push(id), decide(id)) } as unknown as ApprovalService;
    return { approvals, waits };
  }

  it("waits through callWithApproval, shows waiting-approval meanwhile and re-submits with the approvalId", async () => {
    const gate = new FakeGate();
    let ran = 0;
    gate.register(tool("send_newsletter", { action: "message-people" }), async (_i, ctx) => (++ran, `sent (approval ${ctx.approvalId})`));
    gate.pending.set("send_newsletter", "apr_1");
    const statuses: string[] = [];
    let h: ReturnType<typeof harness> | undefined;
    const { approvals } = waitingApprovals((id) => {
      statuses.push(h?.runtime.get(h.runtime.active()[0] ?? "")?.status ?? "");
      return { id, status: "approved" } as Approval;
    });
    h = harness([callTool("send_newsletter"), say("sent")], { tools: gate, approvals });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(statuses).toEqual(["waiting-approval"]);
    expect(ran).toBe(1);
    expect(gate.calls.map((c) => c.approvalId)).toEqual([undefined, "apr_1"]);
    expect(gate.calls[0]?.id).toBe(gate.calls[1]?.id);
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toBe("sent (approval apr_1)");
    const updates = h.events.filter((e) => e.type === "run.updated" && e.runId === run.id).map((e) => (e.type === "run.updated" ? e.data.status : ""));
    expect(updates).toEqual(["running", "waiting-approval", "running", "running"]);
    expect(run.status).toBe("succeeded");
  });

  it("returns a denial when the approval is refused", async () => {
    const gate = new FakeGate();
    gate.register(tool("send_newsletter"), async () => "sent");
    gate.pending.set("send_newsletter", "apr_1");
    const { approvals } = waitingApprovals((id) => ({ id, status: "denied" }) as Approval);
    const h = harness([callTool("send_newsletter"), say("ok")], { tools: gate, approvals });
    await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toMatchObject({ gate: "denied", error: expect.stringContaining("denied") });
    expect(gate.calls).toHaveLength(1);
  });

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

  it("follows approval events that carry the runId (gated calls made for the run elsewhere, e.g. over MCP)", async () => {
    const gate = new FakeGate();
    const open = deferred<void>();
    const reached = deferred<void>();
    gate.register(tool("slow"), async () => {
      reached.resolve();
      await open.promise;
      return "ok";
    });
    const h = harness([callTool("slow"), say("done")], { tools: gate });
    const { run: started, done } = h.runtime.start({ agent: makeAgent(), input: "x" });
    await reached.promise;
    const approval = { id: "apr_mcp", agentId: "agt_seo", runId: started.id, kind: "tool-call", title: "t", explanation: "e", payload: {}, status: "pending", createdAt: nowIso() } as const;
    h.bus.publish({ type: "approval.requested", runId: started.id, data: approval });
    expect(h.runtime.get(started.id)?.status).toBe("waiting-approval");
    h.bus.publish({ type: "approval.resolved", runId: started.id, data: { ...approval, status: "approved" } });
    expect(h.runtime.get(started.id)?.status).toBe("running");
    open.resolve();
    expect((await done).status).toBe("succeeded");
  });
});
