import { describe, expect, it, vi } from "vitest";
import type { ToolContext } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { FREE, callDecided, callOf, ctxOf, ok, setup, tool } from "./gate-fixtures.ts";
import { createApprovalService, createAuditLog, createToolGate } from "../src/index.ts";
import { makeAgent, makeBus, tick } from "./helpers.ts";

describe("tool gate: approvals never block", () => {
  it("answers pending-approval with an approvalId, gives an identical call the same card, and runs the re-submitted call once approved", async () => {
    const { gate, approvals, seen } = setup();
    let seenCtx: ToolContext | undefined;
    gate.register(tool("write_file", { action: "write" }), async (input, ctx) => {
      seenCtx = ctx;
      return { wrote: input.path };
    });
    const agent = makeAgent();
    const call = callOf(agent, "write_file", { path: "a.md" });
    const first = await gate.call(call, ctxOf(agent));
    expect(first).toMatchObject({ ok: false, gate: "pending-approval" });
    expect(first.approvalId).toMatch(/^apr_/);
    expect(first.output).toBeUndefined();

    const again = await gate.call(callOf(agent, "write_file", { path: "a.md" }, { runId: "run_2" }), ctxOf(agent, { runId: "run_2" }));
    expect(again).toMatchObject({ gate: "pending-approval", approvalId: first.approvalId });
    expect(approvals.pending()).toHaveLength(1);
    expect(approvals.pending()[0]).toMatchObject({ kind: "tool-call", title: "SEO wil via write_file iets schrijven of wijzigen (path: a.md)", payload: { source: "tool-gate", toolId: "write_file", input: { path: "a.md" } } });
    expect(approvals.pending()[0]!.expiresAt).toBeDefined();

    expect(await gate.call({ ...call, approvalId: first.approvalId }, ctxOf(agent))).toMatchObject({ gate: "pending-approval", approvalId: first.approvalId });
    approvals.decide(first.approvalId!, true, "once", "phone");
    const done = await gate.call({ ...call, approvalId: first.approvalId }, ctxOf(agent));
    expect(done).toMatchObject({ ok: true, gate: "allowed", approvalId: first.approvalId, output: { wrote: "a.md" } });
    expect(seenCtx?.approvalId).toBe(first.approvalId);

    const forCall = seen.filter((e) => (e.type === "run.tool.call" && e.data.id === call.id) || (e.type === "run.tool.result" && e.data.callId === call.id));
    expect(forCall.map((e) => `${e.type}:${(e.data as { gate?: string }).gate ?? ""}`)).toEqual([
      "run.tool.call:",
      "run.tool.result:pending-approval",
      "run.tool.result:pending-approval",
      "run.tool.result:allowed",
    ]);
  });

  it("works end to end with callWithApproval; scope once asks again for the next call", async () => {
    const { gate, approvals, seen } = setup();
    const handler = vi.fn(ok);
    gate.register(tool("write_file", { action: "write" }), handler);
    const agent = makeAgent();
    expect(await callDecided(gate, approvals, callOf(agent, "write_file", { path: "a.md" }), ctxOf(agent), { approve: true })).toMatchObject({ ok: true });
    expect(await callDecided(gate, approvals, callOf(agent, "write_file", { path: "a.md" }), ctxOf(agent), { approve: false })).toMatchObject({ ok: false, gate: "denied", blockedBy: "person" });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(seen.filter((e) => e.type === "approval.requested")).toHaveLength(2);
  });

  it("a once approval runs exactly one call", async () => {
    const { gate, approvals } = setup();
    const handler = vi.fn(ok);
    gate.register(tool("send_mail", { action: "message-people" }), handler);
    const agent = makeAgent();
    const call = callOf(agent, "send_mail", { to: "a@example.com" });
    const { approvalId } = await gate.call(call, ctxOf(agent));
    approvals.decide(approvalId!, true, "once", "dashboard");
    expect(await gate.call({ ...call, approvalId }, ctxOf(agent))).toMatchObject({ ok: true });
    expect(await gate.call({ ...call, approvalId }, ctxOf(agent))).toMatchObject({ ok: false, gate: "denied" });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("refuses an approvalId that belongs to another call", async () => {
    const { gate, approvals } = setup();
    const handler = vi.fn(ok);
    gate.register(tool("publish", { action: "publish" }), handler);
    gate.register(tool("delete_page", { action: "publish" }), handler);
    const agent = makeAgent();
    const { approvalId } = await gate.call(callOf(agent, "publish", { page: "/a" }), ctxOf(agent));
    approvals.decide(approvalId!, true, "once", "phone");
    expect(await gate.call(callOf(agent, "publish", { page: "/b" }, { approvalId }), ctxOf(agent))).toMatchObject({ gate: "denied" });
    expect(await gate.call(callOf(agent, "delete_page", { page: "/a" }, { approvalId }), ctxOf(agent))).toMatchObject({ gate: "denied" });
    const other = makeAgent({ id: "agt_other", slug: "other" });
    expect(await gate.call(callOf(other, "publish", { page: "/a" }, { approvalId }), ctxOf(other))).toMatchObject({ gate: "denied" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("scope task covers the rest of the task only", async () => {
    const { gate, approvals } = setup();
    gate.register(tool("write_file", { action: "write" }), ok);
    const agent = makeAgent();
    const t1 = { taskId: "tsk_1" };
    expect(await callDecided(gate, approvals, callOf(agent, "write_file", { n: 1 }, t1), ctxOf(agent, t1), { approve: true, scope: "task" })).toMatchObject({ ok: true });
    expect(await gate.call(callOf(agent, "write_file", { n: 2 }, t1), ctxOf(agent, t1))).toMatchObject({ ok: true });
    expect(await gate.call(callOf(agent, "write_file", { n: 3 }, { runId: "run_9", taskId: "tsk_1" }), ctxOf(agent, { runId: "run_9", taskId: "tsk_1" }))).toMatchObject({ ok: true });
    expect(approvals.pending()).toHaveLength(0);
    const t2 = { taskId: "tsk_2" };
    expect(await gate.call(callOf(agent, "write_file", { n: 4 }, t2), ctxOf(agent, t2))).toMatchObject({ gate: "pending-approval" });
  });

  it("always-for-agent is remembered across a restart and can be revoked", async () => {
    const db = Db.memory();
    const first = setup({ db });
    first.gate.register(tool("write_file", { action: "write" }), ok);
    const agent = makeAgent();
    expect(await callDecided(first.gate, first.approvals, callOf(agent, "write_file"), ctxOf(agent), { approve: true, scope: "always-for-agent" })).toMatchObject({ ok: true });

    const second = setup({ db });
    second.gate.register(tool("write_file", { action: "write" }), ok);
    const ran = await second.gate.call(callOf(agent, "write_file", { x: 1 }, { runId: "run_2" }), ctxOf(agent, { runId: "run_2" }));
    expect(ran).toMatchObject({ ok: true });
    expect(ran.approvalId).toMatch(/^apr_/);
    const [grant] = second.gate.grants(agent.id);
    expect(grant).toMatchObject({ effect: "allow", scope: "always-for-agent" });
    expect(second.gate.revokeGrant(grant!.id)).toBe(true);
    expect(second.audit.list().at(-1)).toMatchObject({ actor: "user", action: "grant.revoked" });
    expect(await callDecided(second.gate, second.approvals, callOf(agent, "write_file", {}, { runId: "run_3" }), ctxOf(agent, { runId: "run_3" }), { approve: false, scope: "always-for-agent" })).toMatchObject({ gate: "denied" });
    expect(second.gate.toolsFor(agent)).toEqual([]);
  });

  it("does not spam the person: an identical denied call is refused without a new card", async () => {
    const { gate, approvals, seen } = setup();
    gate.register(tool("send_mail", { action: "message-people" }), ok);
    const agent = makeAgent();
    await callDecided(gate, approvals, callOf(agent, "send_mail", { to: "x@example.com" }), ctxOf(agent), { approve: false });
    expect(await gate.call(callOf(agent, "send_mail", { to: "x@example.com" }, { runId: "run_2" }), ctxOf(agent, { runId: "run_2" }))).toMatchObject({ gate: "denied", blockedBy: "person" });
    expect(seen.filter((e) => e.type === "approval.requested")).toHaveLength(1);
  });

  it("after a restart the re-run of a task finds its pending card, and a card approved meanwhile lets the identical call through once", async () => {
    const db = Db.memory();
    const before = setup({ db });
    const handler = vi.fn(ok);
    before.gate.register(tool("publish", { action: "publish" }), handler);
    const agent = makeAgent();
    const t = { taskId: "tsk_1" };
    const { approvalId } = await before.gate.call(callOf(agent, "publish", { page: "/kopen" }, t), ctxOf(agent, t));

    const after = setup({ db });
    after.gate.register(tool("publish", { action: "publish" }), handler);
    const rerun = { runId: "run_2", taskId: "tsk_1" };
    expect(await after.gate.call(callOf(agent, "publish", { page: "/kopen" }, rerun), ctxOf(agent, rerun))).toMatchObject({ gate: "pending-approval", approvalId });
    expect(after.approvals.pending()).toHaveLength(1);

    after.approvals.decide(approvalId!, true, "once", "phone");
    const third = { runId: "run_3", taskId: "tsk_1" };
    expect(await after.gate.call(callOf(agent, "publish", { page: "/kopen" }, third), ctxOf(agent, third))).toMatchObject({ ok: true, approvalId });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await after.gate.call(callOf(agent, "publish", { page: "/kopen" }, third), ctxOf(agent, third))).toMatchObject({ gate: "pending-approval" });
    expect(after.approvals.pending()).toHaveLength(1);
  });

  it("an expired card counts as a denial; the next identical call gets a fresh card", async () => {
    let now = new Date("2026-12-09T10:00:00Z");
    const { db, bus } = makeBus();
    const audit = createAuditLog({ db, now: () => now });
    const approvals = createApprovalService({ db, events: bus, audit, ttlMs: 60_000, now: () => now });
    const gate = createToolGate({ db, events: bus, audit, approvals, now: () => now });
    gate.register(tool("publish", { action: "publish" }), ok);
    const agent = makeAgent();
    const call = callOf(agent, "publish", { page: "/a" });
    const { approvalId } = await gate.call(call, ctxOf(agent));
    now = new Date("2026-12-09T10:05:00Z");
    expect(await gate.call({ ...call, approvalId }, ctxOf(agent))).toMatchObject({ gate: "denied", error: "the approval request expired without an answer" });
    expect(approvals.get(approvalId!)?.status).toBe("expired");
    const fresh = await gate.call(callOf(agent, "publish", { page: "/a" }), ctxOf(agent));
    expect(fresh.gate).toBe("pending-approval");
    expect(fresh.approvalId).not.toBe(approvalId);
  });

  it("an already aborted call does not put an approval card in front of the person", async () => {
    const { gate, approvals } = setup();
    gate.register(tool("write_file", { action: "write" }), ok);
    const agent = makeAgent();
    const ctl = new AbortController();
    ctl.abort();
    expect(await gate.call(callOf(agent, "write_file"), ctxOf(agent, { signal: ctl.signal }))).toMatchObject({ ok: false, gate: "denied" });
    expect(approvals.pending()).toHaveLength(0);
  });
});

describe("tool gate: Rule of Two", () => {
  it("asks when untrusted input and sensitive data meet an external effect in one task", async () => {
    const { gate, approvals } = setup();
    gate.register(tool("web_fetch", { capabilities: ["reads-untrusted"] }), ok);
    gate.register(tool("crm_read", { capabilities: ["sensitive-data"] }), ok);
    gate.register(tool("send_mail", { action: "message-people", capabilities: ["messages-people"] }), ok);
    const agent = makeAgent({ autonomy: 3, access: { policy: FREE } });
    const task = { taskId: "tsk_1" };

    expect(await gate.call(callOf(agent, "crm_read", {}, task), ctxOf(agent, task))).toMatchObject({ ok: true });
    expect(await gate.call(callOf(agent, "send_mail", { to: "a" }, task), ctxOf(agent, task))).toMatchObject({ ok: true });
    expect(approvals.pending()).toHaveLength(0);

    expect(await gate.call(callOf(agent, "web_fetch", {}, task), ctxOf(agent, task))).toMatchObject({ ok: true });
    expect(await callDecided(gate, approvals, callOf(agent, "send_mail", { to: "b" }, task), ctxOf(agent, task), { approve: true, scope: "always-for-agent" })).toMatchObject({ ok: true });
    const card = approvals.get(gate.grants(agent.id)[0]!.approvalId!);
    expect(card?.payload).toMatchObject({ ruleOfTwo: true });
    expect(card?.explanation).toContain("Rule of Two");

    const other = { taskId: "tsk_2" };
    await gate.call(callOf(agent, "web_fetch", {}, other), ctxOf(agent, other));
    await gate.call(callOf(agent, "crm_read", {}, other), ctxOf(agent, other));
    expect(await gate.call(callOf(agent, "send_mail", { to: "c" }, other), ctxOf(agent, other))).toMatchObject({ gate: "pending-approval" });
  });

  it("an approval given without the Rule of Two does not cover the same call once it applies", async () => {
    const { gate, approvals } = setup();
    gate.register(tool("web_fetch", { capabilities: ["reads-untrusted"] }), ok);
    gate.register(tool("crm_read", { capabilities: ["sensitive-data"] }), ok);
    gate.register(tool("send_mail", { action: "message-people", capabilities: ["messages-people"] }), ok);
    const agent = makeAgent({ autonomy: 2 });
    const task = { taskId: "tsk_1" };
    const call = callOf(agent, "send_mail", { to: "a" }, task);
    const { approvalId } = await gate.call(call, ctxOf(agent, task));
    await gate.call(callOf(agent, "web_fetch", {}, task), ctxOf(agent, task));
    await gate.call(callOf(agent, "crm_read", {}, task), ctxOf(agent, task));
    approvals.decide(approvalId!, true, "once", "phone");
    expect(await gate.call({ ...call, approvalId }, ctxOf(agent, task))).toMatchObject({ gate: "denied" });
    const fresh = await gate.call(callOf(agent, "send_mail", { to: "a" }, task), ctxOf(agent, task));
    expect(fresh.gate).toBe("pending-approval");
    expect(approvals.get(fresh.approvalId!)?.payload).toMatchObject({ ruleOfTwo: true });
  });

  it("remembers what a task brought in across a restart, until endRun", async () => {
    const db = Db.memory();
    const register = (g: ReturnType<typeof setup>["gate"]) => {
      g.register(tool("web_fetch", { capabilities: ["reads-untrusted"] }), ok);
      g.register(tool("crm_read", { capabilities: ["sensitive-data"] }), ok);
      g.register(tool("send_mail", { action: "message-people", capabilities: ["messages-people"] }), ok);
    };
    const agent = makeAgent({ autonomy: 3, access: { policy: FREE } });
    const task = { taskId: "tsk_1" };
    const first = setup({ db });
    register(first.gate);
    await first.gate.call(callOf(agent, "web_fetch", {}, task), ctxOf(agent, task));
    await first.gate.call(callOf(agent, "crm_read", {}, task), ctxOf(agent, task));

    const second = setup({ db });
    register(second.gate);
    const rerun = { runId: "run_2", taskId: "tsk_1" };
    expect(await second.gate.call(callOf(agent, "send_mail", { to: "a" }, rerun), ctxOf(agent, rerun))).toMatchObject({ gate: "pending-approval" });
    second.gate.endRun("tsk_1");
    expect(await second.gate.call(callOf(agent, "send_mail", { to: "b" }, rerun), ctxOf(agent, rerun))).toMatchObject({ ok: true });
  });
});

describe("tool gate: kill switch", () => {
  it("stopAll aborts running calls, withdraws pending cards, and holds new calls until resumed", async () => {
    const { gate, approvals, audit, seen } = setup();
    gate.register(tool("slow"), () => new Promise((resolve) => setTimeout(() => resolve("late"), 5_000)));
    gate.register(tool("write_file", { action: "write" }), ok);
    gate.register(tool("read"), ok);
    const agent = makeAgent();
    const running = gate.call(callOf(agent, "slow"), ctxOf(agent));
    const write = callOf(agent, "write_file", { path: "a" });
    const pending = await gate.call(write, ctxOf(agent));
    const waiting = approvals.waitFor(pending.approvalId!);
    await tick(5);

    expect(gate.stopAll({ reason: "hotkey" })).toEqual({ aborted: 1, expiredApprovals: 1 });
    expect(await running).toMatchObject({ ok: false, gate: "denied", error: "stopped by the kill switch" });
    await expect(waiting).resolves.toMatchObject({ status: "expired" });
    expect(approvals.decide(pending.approvalId!, true, "always-for-agent", "phone").status).toBe("expired");
    expect(gate.grants(agent.id)).toEqual([]);
    expect(gate.halted()).toBe(true);
    expect(await gate.call(callOf(agent, "read"), ctxOf(agent))).toMatchObject({ gate: "denied" });

    gate.resumeAll();
    expect(gate.halted()).toBe(false);
    expect(await gate.call(callOf(agent, "read"), ctxOf(agent))).toMatchObject({ ok: true });
    const again = await gate.call(callOf(agent, "write_file", { path: "a" }), ctxOf(agent));
    expect(again.gate).toBe("pending-approval");
    expect(again.approvalId).not.toBe(pending.approvalId);
    expect(audit.list().map((e) => e.action)).toEqual(expect.arrayContaining(["gate.stop-all", "gate.resume-all", "approval.expired"]));
    expect(audit.list().find((e) => e.action === "gate.stop-all")?.actor).toBe("user");
    expect(audit.verify()).toEqual({ ok: true });
    expect(seen.some((e) => e.type === "approval.resolved" && e.data.status === "expired")).toBe(true);
  });

  it("an approval given just before the stop cannot be used after it", async () => {
    const { gate, approvals } = setup();
    const handler = vi.fn(ok);
    gate.register(tool("publish", { action: "publish" }), handler);
    const agent = makeAgent();
    const call = callOf(agent, "publish", { page: "/a" });
    const { approvalId } = await gate.call(call, ctxOf(agent));
    approvals.decide(approvalId!, true, "once", "phone");
    expect(gate.stopAll()).toEqual({ aborted: 0, expiredApprovals: 0 });
    gate.resumeAll();
    expect(await gate.call({ ...call, approvalId }, ctxOf(agent))).toMatchObject({ gate: "denied" });
    expect(await gate.call(callOf(agent, "publish", { page: "/a" }), ctxOf(agent))).toMatchObject({ gate: "pending-approval" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("the halt survives a restart", async () => {
    const db = Db.memory();
    const first = setup({ db });
    first.gate.stopAll({ reason: "test" });
    const second = setup({ db });
    second.gate.register(tool("read"), ok);
    const agent = makeAgent();
    expect(second.gate.halted()).toBe(true);
    expect(await second.gate.call(callOf(agent, "read"), ctxOf(agent))).toMatchObject({ gate: "denied" });
    second.gate.resumeAll({ by: "user:dev_phone" });
    expect(second.audit.list().at(-1)).toMatchObject({ actor: "user:dev_phone", action: "gate.resume-all" });
    expect(await second.gate.call(callOf(agent, "read"), ctxOf(agent))).toMatchObject({ ok: true });
  });
});
