import { describe, expect, it } from "vitest";
import { nowIso, type Approval, type ApprovalService, type ChangeLedger, type ChangeRecord, type GenerateRequest, type MemoryService } from "@teambot/contracts";
import type { DelegateRequest } from "../src/index.ts";
import { callTool, FakeGate, harness, lastToolResult, makeAgent, makeTask, say, tool } from "./fakes.ts";

const evidence = [{ claim: "CTR 1.2% vs 4% average for position 3", source: "https://search.google.com/search-console", trust: "official" }];

describe("memory tools", () => {
  it("memory_write stores an agent-sourced item in the agent's private scope; memory_search is scoped to the agent", async () => {
    const written: unknown[] = [];
    const searched: unknown[] = [];
    const memory = {
      contextFor: async () => [],
      captureFromTurn: async () => [],
      write: (item: Record<string, unknown>, actor: string) => {
        written.push({ item, actor });
        return { ...item, id: "mem_1", createdAt: nowIso(), updatedAt: nowIso() };
      },
      search: async (q: unknown) => {
        searched.push(q);
        return [{ item: { id: "mem_1", kind: "fact", scope: { level: "private" }, content: "Shop runs on WooCommerce", source: { kind: "agent", at: nowIso() }, confidence: 0.9, entityIds: [], tags: [], pinned: false, createdAt: "", updatedAt: "" }, score: 1, why: "keyword" }];
      },
    } as unknown as MemoryService;
    const h = harness(
      [callTool("memory_write", { content: "Shop runs on WooCommerce", kind: "fact", tags: ["shop"] }), callTool("memory_search", { query: "shop platform" }), say("ok")],
      { memory },
    );
    const run = await h.runtime.run({ agent: makeAgent({ teamId: "tem_web" }), input: "x" });
    expect(written[0]).toMatchObject({
      actor: "agt_seo",
      item: { kind: "fact", content: "Shop runs on WooCommerce", scope: { level: "private", agentId: "agt_seo", teamId: "tem_web" }, source: { kind: "agent", ref: run.id }, tags: ["shop"], pinned: false },
    });
    expect(searched[0]).toMatchObject({ query: "shop platform", agentId: "agt_seo", limit: 8 });
    expect(lastToolResult(h.model.requests[2] as GenerateRequest)).toEqual([{ id: "mem_1", kind: "fact", content: "Shop runs on WooCommerce", confidence: 0.9, source: "agent", score: 1 }]);
  });

  it("rejects invalid input with a readable error", async () => {
    const memory = { contextFor: async () => [], captureFromTurn: async () => [], write: () => { throw new Error("unreachable"); } } as unknown as MemoryService;
    const h = harness([callTool("memory_write", { content: "x", kind: "gossip" }), say("ok")], { memory });
    await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(JSON.stringify(lastToolResult(h.model.requests[1] as GenerateRequest))).toContain("Invalid input for memory_write");
  });
});

describe("delegate", () => {
  it("hands work to a colleague through the injected delegate function", async () => {
    const calls: DelegateRequest[] = [];
    const delegate = async (req: DelegateRequest) => {
      calls.push(req);
      return { taskId: "tsk_child", status: "done" as const, result: { outcome: "succeeded" as const, summary: "Done", evidence: [], followUps: [] } };
    };
    const h = harness([callTool("delegate", { to: "content", title: "Rewrite intro", goal: "Make the intro shorter", doneWhen: ["under 80 words"] }), say("ok")], { delegate });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask({ goalId: "gol_1" }) });
    expect(calls[0]).toMatchObject({
      to: "content",
      runId: run.id,
      parentTaskId: "tsk_1",
      wait: true,
      assignment: { text: "Rewrite intro\n\nMake the intro shorter", doneWhen: ["under 80 words"], goalId: "gol_1", attachments: [] },
    });
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toMatchObject({ taskId: "tsk_child", status: "done" });
  });

  it("enforces mayContact and refuses self-delegation", async () => {
    let called = 0;
    const delegate = async () => (called++, { taskId: "t", status: "queued" as const });
    const h = harness([callTool("delegate", { to: "finance", title: "t", goal: "g" }), callTool("delegate", { to: "seo", title: "t", goal: "g" }), say("ok")], { delegate });
    await h.runtime.run({ agent: makeAgent({ access: { tools: ["*"], mayContact: { agents: ["content", "seo"], user: true, external: false } } }), input: "x" });
    expect(called).toBe(0);
    expect(JSON.stringify(lastToolResult(h.model.requests[1] as GenerateRequest))).toContain("may not hand work to finance");
    expect(JSON.stringify(lastToolResult(h.model.requests[2] as GenerateRequest))).toContain("cannot delegate to itself");
  });
});

describe("ask_user", () => {
  it("returns the answer when an askUser function is wired", async () => {
    const h = harness([callTool("ask_user", { question: "Which domain?", options: ["a.nl", "b.nl"] }), say("Going with b.nl")], { askUser: async (q) => (q.options.includes("b.nl") ? "b.nl" : undefined) });
    const run = await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(run.status).toBe("succeeded");
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toEqual({ answer: "b.nl" });
  });

  it("pauses the run with the question as a needs-decision report when nobody answers", async () => {
    const h = harness([callTool("ask_user", { question: "May I spend 20 euro on ads?" }), say("never")]);
    const run = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    expect(run.status).toBe("paused");
    expect(run.report).toMatchObject({ outcome: "needs-decision", reason: "asked-user", question: { text: "May I spend 20 euro on ads?", options: [] } });
    expect(h.model.requests).toHaveLength(1);
  });

  it("refuses when the agent may not contact the user", async () => {
    const h = harness([callTool("ask_user", { question: "Anything?" }), say("ok")]);
    await h.runtime.run({ agent: makeAgent({ access: { tools: ["*"], mayContact: { agents: ["*"], user: false, external: false } } }), input: "x" });
    expect(JSON.stringify(lastToolResult(h.model.requests[1] as GenerateRequest))).toContain("may not contact the user");
  });
});

describe("change ledger", () => {
  function ledger() {
    const applied: string[] = [];
    const proposals: unknown[] = [];
    const changes = {
      propose: async (agentId: string, p: Record<string, unknown>, taskId?: string) => {
        proposals.push({ agentId, p, taskId });
        return { ...p, id: "chg_1", agentId, status: "proposed", createdAt: nowIso() } as unknown as ChangeRecord;
      },
      markApplied: (id: string) => {
        applied.push(id);
        return {} as ChangeRecord;
      },
    } as unknown as ChangeLedger;
    return { changes, applied, proposals };
  }

  it("records a proposal and carries its id on the gated call that makes the change", async () => {
    const { changes, applied, proposals } = ledger();
    const gate = new FakeGate();
    gate.register(tool("cms_update_title", { action: "write", requiresChangeProposal: true, inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } }), async () => ({ updated: true }));
    const proposal = {
      resource: "site:example.nl/page:/",
      kind: "page-meta",
      problem: "The title does not match the main query",
      evidence,
      expectedEffect: "CTR up to 3%",
      metric: "gsc:ctr page=/ 28d",
      measureAfterDays: 28,
      rollbackPlan: "Restore the old title",
    };
    const h = harness([callTool("change_propose", proposal), callTool("cms_update_title", { title: "New", changeProposalId: "chg_1" }), say("done")], { tools: gate, changes });
    await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });

    const spec = (h.model.requests[0] as GenerateRequest).tools?.find((t) => t.id === "cms_update_title");
    expect((spec?.inputSchema["required"] as string[]).sort()).toEqual(["changeProposalId", "title"]);
    expect(proposals[0]).toMatchObject({ agentId: "agt_seo", taskId: "tsk_1", p: { resource: "site:example.nl/page:/", evidence: [{ claim: evidence[0]?.claim, trust: "official" }] } });
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toEqual({ id: "chg_1", status: "proposed" });
    const call = gate.calls.find((c) => c.toolId === "cms_update_title");
    expect(call?.changeProposalId).toBe("chg_1");
    expect(call?.input).toEqual({ title: "New" });
    expect(applied).toEqual(["chg_1"]);
  });

  it("rejects a proposal without evidence before it reaches the ledger", async () => {
    const { changes, proposals } = ledger();
    const h = harness([callTool("change_propose", { resource: "site:x", kind: "page-meta", problem: "Title is too long for mobile", evidence: [], expectedEffect: "better CTR", metric: "ctr", measureAfterDays: 28, rollbackPlan: "revert" }), say("ok")], { changes });
    await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(proposals).toHaveLength(0);
    expect(JSON.stringify(lastToolResult(h.model.requests[1] as GenerateRequest))).toContain("Invalid input for change_propose");
  });
});

describe("approvals", () => {
  it("waits for a pending approval and retries the call once approved", async () => {
    const gate = new FakeGate();
    let ran = 0;
    gate.register(tool("send_newsletter", { action: "message-people" }), async () => (++ran, "sent"));
    gate.pending.set("send_newsletter", "apr_1");
    const statuses: string[] = [];
    let runtimeRef: ReturnType<typeof harness>["runtime"] | undefined;
    const approvals = {
      waitFor: async (id: string) => {
        statuses.push(runtimeRef?.get(runtimeRef.active()[0] ?? "")?.status ?? "");
        return { id, status: "approved" } as Approval;
      },
    } as unknown as ApprovalService;
    const h = harness([callTool("send_newsletter"), say("sent")], { tools: gate, approvals });
    runtimeRef = h.runtime;
    const run = await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(statuses).toEqual(["waiting-approval"]);
    expect(ran).toBe(1);
    expect(gate.calls).toHaveLength(2);
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toBe("sent");
    expect(run.status).toBe("succeeded");
  });

  it("returns a denial when the approval is refused", async () => {
    const gate = new FakeGate();
    gate.register(tool("send_newsletter"), async () => "sent");
    gate.pending.set("send_newsletter", "apr_1");
    const approvals = { waitFor: async (id: string) => ({ id, status: "denied" }) as Approval } as unknown as ApprovalService;
    const h = harness([callTool("send_newsletter"), say("ok")], { tools: gate, approvals });
    await h.runtime.run({ agent: makeAgent(), input: "x" });
    expect(lastToolResult(h.model.requests[1] as GenerateRequest)).toMatchObject({ gate: "denied" });
    expect(gate.calls).toHaveLength(1);
  });
});
