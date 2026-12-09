import { describe, expect, it, vi } from "vitest";
import { ServiceError, errorStatus, waitKey } from "@teambot/contracts";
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

  it("decided(): approved, denied and expired ones, the most recently decided first, with since and limit", () => {
    let now = new Date("2026-12-09T10:00:00Z");
    const svc = createApprovalService({ db: Db.memory(), ttlMs: { spend: 60_000 }, now: () => now });
    const approved = svc.request(req);
    const denied = svc.request(req);
    const expiring = svc.request({ ...req, kind: "spend" });
    const open = svc.request(req);
    svc.decide(approved.id, true, "once", "phone");
    now = new Date("2026-12-09T10:00:30Z");
    svc.decide(denied.id, false, "once", "dashboard");
    now = new Date("2026-12-09T10:02:00Z");
    expect(svc.decided().map((a) => [a.id, a.status])).toEqual([
      [expiring.id, "expired"],
      [denied.id, "denied"],
      [approved.id, "approved"],
    ]);
    expect(svc.decided({ limit: 2 }).map((a) => a.id)).toEqual([expiring.id, denied.id]);
    expect(svc.decided({ since: "2026-12-09T10:00:30.000Z" }).map((a) => a.id)).toEqual([expiring.id, denied.id]);
    expect(svc.pending().map((a) => a.id)).toEqual([open.id]);
  });

  it("decided() is empty when nothing was decided", () => {
    const svc = createApprovalService({ db: Db.memory() });
    svc.request(req);
    expect(svc.decided()).toEqual([]);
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

describe("approval service v2", () => {
  it("puts expiresAt on the approval itself, per kind", () => {
    const now = new Date("2026-12-09T10:00:00Z");
    const svc = createApprovalService({ db: Db.memory(), ttlMs: { spend: 60_000 }, now: () => now });
    expect(svc.request(req).expiresAt).toBe("2026-12-10T10:00:00.000Z");
    const spend = svc.request({ ...req, kind: "spend" });
    expect(spend.expiresAt).toBe("2026-12-09T10:01:00.000Z");
    expect(svc.get(spend.id)?.expiresAt).toBe(spend.expiresAt);
    expect(svc.pending().map((a) => a.expiresAt).sort()).toEqual(["2026-12-09T10:01:00.000Z", "2026-12-10T10:00:00.000Z"]);
  });

  it("get() returns an overdue approval as expired and signals its wait key", () => {
    let now = new Date("2026-12-09T10:00:00Z");
    const signal = vi.fn(() => 1);
    const svc = createApprovalService({ db: Db.memory(), ttlMs: 60_000, scheduler: { signal }, now: () => now });
    const a = svc.request(req);
    now = new Date("2026-12-09T10:02:00Z");
    expect(svc.get(a.id)).toMatchObject({ status: "expired", decidedAt: "2026-12-09T10:02:00.000Z" });
    expect(signal).toHaveBeenCalledWith(waitKey.approval(a.id), { status: "expired" });
  });

  it("expire() withdraws a pending card at once and leaves decided ones alone", async () => {
    const { db, bus, seen } = makeBus();
    const audit = createAuditLog({ db });
    const svc = createApprovalService({ db, events: bus, audit });
    const a = svc.request(req);
    const waiting = svc.waitFor(a.id);
    expect(svc.expire(a.id)?.status).toBe("expired");
    await expect(waiting).resolves.toMatchObject({ status: "expired" });
    expect(svc.expire(a.id)?.status).toBe("expired");
    const b = svc.request(req);
    svc.decide(b.id, true, "once", "dashboard");
    expect(svc.expire(b.id)?.status).toBe("approved");
    expect(seen.filter((e) => e.type === "approval.resolved")).toHaveLength(2);
    expect(audit.list().find((e) => e.action === "approval.expired")?.actor).toBe("system:security");
  });

  it("follows the actor rule: requests by the agent, decisions by the person who decided", () => {
    const { db } = makeBus();
    const audit = createAuditLog({ db });
    const svc = createApprovalService({ db, audit });
    const a = svc.request(req);
    const b = svc.request(req);
    const c = svc.request(req);
    svc.decide(a.id, true, "once", "dashboard");
    svc.decide(b.id, false, "once", "phone", "user:dev_iphone");
    svc.decide(c.id, true, "once", "policy");
    expect(audit.list().map((e) => `${e.actor} ${e.action}`)).toEqual([
      "agent:agt_seo approval.requested",
      "agent:agt_seo approval.requested",
      "agent:agt_seo approval.requested",
      "user approval.approved",
      "user:dev_iphone approval.denied",
      "system:security approval.approved",
    ]);
  });

  it("refuses unknown ids (404) and deciders that are not a person (403)", async () => {
    const svc = createApprovalService({ db: Db.memory() });
    const a = svc.request(req);
    let err: unknown;
    try {
      svc.decide("apr_missing", true, "once", "dashboard");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ServiceError);
    expect(errorStatus(err)).toBe(404);
    expect(() => svc.decide(a.id, true, "always-for-agent", "channel", "agent:agt_seo")).toThrow(/only a person/);
    expect(svc.get(a.id)?.status).toBe("pending");
    await expect(svc.waitFor("apr_missing")).rejects.toMatchObject({ status: 404 });
  });

  it("prune deletes old decided approvals and never a pending one", () => {
    let now = new Date("2026-12-09T10:00:00Z");
    const svc = createApprovalService({ db: Db.memory(), ttlMs: 60_000, now: () => now });
    const old = svc.request(req);
    svc.decide(old.id, true, "once", "dashboard");
    const lapsed = svc.request(req);
    const open = svc.request({ ...req, kind: "spend" });
    now = new Date("2026-12-09T10:00:50Z");
    const keep = svc.request(req);
    svc.decide(keep.id, false, "once", "dashboard");
    now = new Date("2026-12-09T10:01:10Z");
    expect(svc.sweep()).toBe(2);
    const fresh = svc.request(req);
    expect(svc.prune("2026-12-09T10:00:45.000Z")).toBe(1);
    expect(svc.get(old.id)).toBeUndefined();
    expect(svc.get(lapsed.id)?.status).toBe("expired");
    expect(svc.get(keep.id)?.status).toBe("denied");
    expect(svc.prune("2026-12-09T11:00:00.000Z")).toBe(3);
    expect(svc.get(open.id)).toBeUndefined();
    expect(svc.get(fresh.id)?.status).toBe("pending");
  });
});
