import { describe, expect, it } from "vitest";
import { JOB_KIND, RoutineResult, type Job } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { createApprovalService, createAuditLog, createBudgetService, createSecuritySweep, createToolGate } from "../src/index.ts";
import { callOf, ctxOf, ok, tool } from "./gate-fixtures.ts";
import { makeAgent, makeBus } from "./helpers.ts";

const job = (): Job => ({ id: "job_1", queue: "system", kind: JOB_KIND.approvalsSweep, payload: {}, status: "running", attempts: 1, maxAttempts: 3, runAt: "2026-12-09T00:00:00.000Z", createdAt: "2026-12-09T00:00:00.000Z", updatedAt: "2026-12-09T00:00:00.000Z" });
const ctl = { heartbeat() {}, signal: new AbortController().signal, wait(): never { throw new Error("no wait"); }, checkpoint() {} };

describe("security.sweep job", () => {
  it("expires overdue approvals and removes rows past their retention, silently", async () => {
    let now = new Date("2026-08-01T10:00:00Z");
    const clock = () => now;
    const { db, bus } = makeBus();
    const audit = createAuditLog({ db, now: clock });
    const approvals = createApprovalService({ db, events: bus, audit, now: clock });
    const gate = createToolGate({ db, events: bus, audit, approvals, now: clock });
    const budget = createBudgetService({ db, now: clock });
    gate.register(tool("write_file", { action: "write" }), ok);
    gate.register(tool("web_fetch", { capabilities: ["reads-untrusted"] }), ok);
    const agent = makeAgent();
    await gate.call(callOf(agent, "web_fetch", {}, { taskId: "tsk_old" }), ctxOf(agent, { taskId: "tsk_old" }));
    const old = await gate.call(callOf(agent, "write_file", { n: 1 }), ctxOf(agent));
    budget.record(agent.id, { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0, costUsd: 0.1 });
    now = new Date("2026-11-20T10:00:00Z");
    await gate.call(callOf(agent, "web_fetch", { recent: true }), ctxOf(agent));

    now = new Date("2026-12-09T10:00:00Z");
    const fresh = approvals.request({ agentId: agent.id, kind: "tool-call", title: "t", explanation: "e", payload: {} });
    const sweep = createSecuritySweep({ approvals, gate, budget, now: clock });
    const result = await sweep.handler(job(), ctl);
    expect(RoutineResult.parse(result)).toMatchObject({ nothing: true });
    expect(approvals.get(old.approvalId!)).toBeUndefined();
    expect(approvals.get(fresh.id)?.status).toBe("pending");
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM security_gate_asks")?.n).toBe(0);
    expect(db.all<{ scope_key: string }>("SELECT scope_key FROM security_taint")).toEqual([{ scope_key: "run_1" }]);
    expect(db.all<{ at: string }>("SELECT at FROM security_calls")).toEqual([{ at: "2026-11-20T10:00:00.000Z" }]);
    expect(budget.usage({ agentId: agent.id, period: "month" }).usd).toBe(0);
    expect(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM security_usage")?.n).toBe(1);
  });

  it("keeps the bookkeeping of a card that is still waiting for the person", async () => {
    let now = new Date("2026-10-01T10:00:00Z");
    const clock = () => now;
    const { db, bus } = makeBus();
    const audit = createAuditLog({ db, now: clock });
    const approvals = createApprovalService({ db, events: bus, audit, ttlMs: { "tool-call": 60 * 86_400_000 }, now: clock });
    const gate = createToolGate({ db, events: bus, audit, approvals, now: clock });
    gate.register(tool("write_file", { action: "write" }), ok);
    const agent = makeAgent();
    const call = callOf(agent, "write_file", { n: 1 });
    const { approvalId } = await gate.call(call, ctxOf(agent));
    now = new Date("2026-11-10T10:00:00Z");
    await createSecuritySweep({ approvals, gate, now: clock }).handler(job(), ctl);
    approvals.decide(approvalId!, true, "once", "dashboard");
    expect(await gate.call({ ...call, approvalId }, ctxOf(agent))).toMatchObject({ ok: true });
  });

  it("reports what it did when run directly", () => {
    let now = new Date("2026-12-09T10:00:00Z");
    const approvals = createApprovalService({ db: Db.memory(), ttlMs: 1_000, now: () => now });
    approvals.request({ agentId: "agt_a", kind: "spend", title: "t", explanation: "e", payload: {} });
    now = new Date("2026-12-09T10:00:05Z");
    expect(createSecuritySweep({ approvals, now: () => now }).run()).toEqual({ expiredApprovals: 1, deletedRows: 0 });
  });
});
