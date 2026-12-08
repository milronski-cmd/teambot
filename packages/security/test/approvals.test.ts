import { describe, expect, it, vi } from "vitest";
import { Db } from "@teambot/store";
import { createApprovalService, createAuditLog } from "../src/index.ts";
import { makeBus, tick } from "./helpers.ts";

const req = { agentId: "agt_seo", kind: "tool-call" as const, title: "Publish", explanation: "Publish a page", payload: {} };

describe("approval service", () => {
  it("requests, decides and resolves waiters, with events, audit and a scheduler signal", async () => {
    const { db, bus, seen } = makeBus();
    const audit = createAuditLog({ db });
    const signal = vi.fn(() => 1);
    const svc = createApprovalService({ db, events: bus, audit, scheduler: { signal } });
    const a = svc.request(req);
    expect(a.status).toBe("pending");
    expect(svc.pending().map((x) => x.id)).toEqual([a.id]);
    const waiting = svc.waitFor(a.id);
    const decided = svc.decide(a.id, true, "task", "phone");
    expect(decided).toMatchObject({ status: "approved", scope: "task", decidedVia: "phone" });
    await expect(waiting).resolves.toMatchObject({ status: "approved" });
    expect(svc.pending()).toHaveLength(0);
    expect(seen.map((e) => e.type)).toEqual(["approval.requested", "approval.resolved"]);
    expect(signal).toHaveBeenCalledWith(`approval:${a.id}`, { status: "approved", scope: "task" });
    expect(audit.list().map((e) => e.action)).toEqual(["approval.requested", "approval.approved"]);
    expect(audit.verify()).toEqual({ ok: true });
  });

  it("the first decision wins; a second one changes nothing", () => {
    const svc = createApprovalService({ db: Db.memory() });
    const a = svc.request(req);
    svc.decide(a.id, false, "once", "dashboard");
    expect(svc.decide(a.id, true, "always-for-agent", "phone")).toMatchObject({ status: "denied", decidedVia: "dashboard" });
  });

  it("survives a restart: a new instance on the same database sees and decides the pending approval", async () => {
    const db = Db.memory();
    const first = createApprovalService({ db });
    const a = first.request(req);
    const second = createApprovalService({ db });
    expect(second.pending().map((x) => x.id)).toEqual([a.id]);
    const waiting = second.waitFor(a.id);
    second.decide(a.id, true, "once", "dashboard");
    await expect(waiting).resolves.toMatchObject({ status: "approved" });
    await expect(first.waitFor(a.id)).resolves.toMatchObject({ status: "approved" });
  });

  it("expires instead of waiting forever", async () => {
    const { db, bus, seen } = makeBus();
    const svc = createApprovalService({ db, events: bus, ttlMs: 30 });
    const a = svc.request(req);
    await expect(svc.waitFor(a.id)).resolves.toMatchObject({ status: "expired" });
    expect(seen.at(-1)).toMatchObject({ type: "approval.resolved", data: { status: "expired" } });
    expect(svc.decide(a.id, true, "once", "phone").status).toBe("expired");
  });

  it("sweeps overdue approvals using the injected clock", () => {
    let now = new Date("2026-12-09T10:00:00Z");
    const svc = createApprovalService({ db: Db.memory(), ttlMs: { "tool-call": 60_000 }, now: () => now });
    svc.request(req);
    svc.request({ ...req, kind: "spend" });
    now = new Date("2026-12-09T10:02:00Z");
    expect(svc.pending().map((a) => a.kind)).toEqual(["spend"]);
  });

  it("waitFor can be aborted without deciding", async () => {
    const svc = createApprovalService({ db: Db.memory() });
    const a = svc.request(req);
    const ctl = new AbortController();
    const waiting = svc.waitFor(a.id, ctl.signal);
    await tick();
    ctl.abort();
    await expect(waiting).rejects.toBeDefined();
    expect(svc.get(a.id)?.status).toBe("pending");
  });
});

describe("approval service robustness", () => {
  it("a failing scheduler or audit does not undo the decision or strand waiters", async () => {
    const db = Db.memory();
    const svc = createApprovalService({ db, scheduler: { signal: () => { throw new Error("scheduler down"); } } });
    const a = svc.request(req);
    const waiting = svc.waitFor(a.id);
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(svc.decide(a.id, true, "once", "phone").status).toBe("approved");
      await expect(waiting).resolves.toMatchObject({ status: "approved" });
      expect(svc.get(a.id)?.status).toBe("approved");
    } finally {
      spy.mockRestore();
    }
  });

  it("a waiter on another instance settles at the deadline even when the approval was decided elsewhere", async () => {
    const db = Db.memory();
    const first = createApprovalService({ db, ttlMs: 40 });
    const second = createApprovalService({ db, ttlMs: 40 });
    const a = first.request(req);
    const waiting = first.waitFor(a.id);
    second.decide(a.id, true, "task", "dashboard");
    await expect(waiting).resolves.toMatchObject({ status: "approved", scope: "task" });
  });

  it("ignores decision fields smuggled into a request", () => {
    const svc = createApprovalService({ db: Db.memory() });
    const a = svc.request({ ...req, scope: "always-for-agent", decidedVia: "policy", decidedAt: "2026-01-01T00:00:00.000Z" });
    expect(a).toMatchObject({ status: "pending" });
    expect(a.scope).toBeUndefined();
    expect(a.decidedVia).toBeUndefined();
  });
});
