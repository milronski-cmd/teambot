import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CHANGE_PROPOSAL_FIELD, ChangeRecord, ToolFailure, nowIso, type Login, type RecordedCall, type ToolContext } from "@teambot/contracts";
import { createApprovalService, createAuditLog, createBudgetService, createToolGate, createVault, fileProtector, type SecurityVault, type ToolGateDeps } from "../src/index.ts";
import { FREE, callDecided, callOf, ctxOf, ok, setup, tool } from "./gate-fixtures.ts";
import { makeAgent, makeBus, tempDir, tick } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("tool gate: spend", () => {
  it("books reported cost at once (also when the tool fails afterwards) and refuses over budget", async () => {
    const { db } = makeBus();
    const agent = makeAgent({ budget: { usdPerDay: 1 } });
    const budget = createBudgetService({ db, agents: { get: () => agent, teams: () => [] } });
    const { gate } = setup({ db, extra: { budget } });
    gate.register(tool("paid_api"), async (_input, ctx) => {
      ctx.reportCost(0.25);
      ctx.reportCost(0.25);
      return "done";
    });
    gate.register(tool("paid_then_fail"), async (_input, ctx) => {
      ctx.reportCost(0.3);
      throw new Error("upstream 500 after charging");
    });
    expect(await gate.call(callOf(agent, "paid_api"), ctxOf(agent))).toMatchObject({ ok: true, costUsd: 0.5 });
    expect(await gate.call(callOf(agent, "paid_then_fail"), ctxOf(agent))).toMatchObject({ ok: false, gate: "allowed", costUsd: 0.3 });
    expect(budget.spent({ agentId: agent.id, period: "day" })).toBeCloseTo(0.8);
    expect(await gate.call(callOf(agent, "paid_api"), ctxOf(agent))).toMatchObject({ ok: true });
    expect(await gate.call(callOf(agent, "paid_api"), ctxOf(agent))).toMatchObject({ ok: false, gate: "over-budget" });
  });

  it("passes the tool's cost estimate to the budget check", async () => {
    const { db } = makeBus();
    const agent = makeAgent({ budget: { usdPerDay: 1 } });
    const budget = createBudgetService({ db, agents: { get: () => agent, teams: () => [] } });
    budget.record(agent.id, { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0.9 });
    const { gate } = setup({ db, extra: { budget } });
    gate.register(tool("cheap"), ok);
    gate.register(tool("pricey", { costEstimateUsd: 0.5 }), ok);
    expect(await gate.call(callOf(agent, "cheap"), ctxOf(agent))).toMatchObject({ ok: true });
    expect(await gate.call(callOf(agent, "pricey"), ctxOf(agent))).toMatchObject({ gate: "over-budget" });
  });
});

describe("tool gate: change proposals", () => {
  const agent = makeAgent({ autonomy: 3, access: { policy: FREE } });
  const base = {
    resource: "site:example.nl/page:/kopen", kind: "page-meta", problem: "CTR dropped 40% in 28 days", expectedEffect: "CTR back to 3%",
    evidence: [{ claim: "CTR 1.8%", source: { kind: "api", at: nowIso() } }], metric: "gsc:ctr page=/kopen 28d", measureAfterDays: 28, rollbackPlan: "restore old title",
    agentId: agent.id, createdAt: nowIso(),
  };

  function ledger(records: ChangeRecord[]) {
    const get = (id: string) => records.find((r) => r.id === id);
    return {
      get,
      authorize: vi.fn((id: string, by: { agentId: string; taskId?: string }) => {
        const r = get(id);
        if (!r) return { ok: false as const, reason: "unknown change proposal" };
        if (r.agentId !== by.agentId) return { ok: false as const, reason: "proposed by another agent" };
        if (r.status === "rejected") return { ok: false as const, reason: `rejected: ${r.rejectionReason}` };
        if (r.status === "proposed" || ((r.status === "applied" || r.status === "measuring") && r.taskId !== undefined && r.taskId === by.taskId)) return { ok: true as const, record: { ...r } };
        return { ok: false as const, reason: `already ${r.status}` };
      }),
      markApplied: vi.fn((id: string) => {
        const r = get(id)!;
        r.status = "applied";
        return r;
      }),
    };
  }

  it("asks ChangeLedger.authorize before the call and marks the change applied after the first success only", async () => {
    const records = [
      ChangeRecord.parse({ ...base, id: "chg_ok", status: "proposed", taskId: "tsk_1" }),
      ChangeRecord.parse({ ...base, id: "chg_cool", status: "rejected", rejectionCode: "cooldown", rejectionReason: "cooldown until next month" }),
      ChangeRecord.parse({ ...base, id: "chg_other", status: "proposed", agentId: "agt_other" }),
    ];
    const changes = ledger(records);
    const handler = vi.fn(ok);
    const { gate } = setup({ extra: { changes } });
    gate.register(tool("set_title", { action: "publish", requiresChangeProposal: true }), handler);
    const t = { taskId: "tsk_1" };

    expect(await gate.call(callOf(agent, "set_title", {}, t), ctxOf(agent, t))).toMatchObject({ gate: "missing-evidence" });
    expect(await gate.call(callOf(agent, "set_title", {}, { ...t, changeProposalId: "chg_cool" }), ctxOf(agent, t))).toMatchObject({ gate: "cooldown" });
    expect(await gate.call(callOf(agent, "set_title", {}, { ...t, changeProposalId: "chg_other" }), ctxOf(agent, t))).toMatchObject({ gate: "missing-evidence" });
    expect(await gate.call(callOf(agent, "set_title", {}, { ...t, changeProposalId: "chg_none" }), ctxOf(agent, t))).toMatchObject({ gate: "missing-evidence" });
    expect(handler).not.toHaveBeenCalled();
    expect(changes.authorize).toHaveBeenCalledWith("chg_cool", { agentId: agent.id, taskId: "tsk_1" });

    expect(await gate.call(callOf(agent, "set_title", { title: "x" }, { ...t, changeProposalId: "chg_ok" }), ctxOf(agent, t))).toMatchObject({ ok: true, gate: "allowed" });
    expect(changes.markApplied).toHaveBeenCalledTimes(1);
    expect(changes.markApplied).toHaveBeenCalledWith("chg_ok");
    expect(await gate.call(callOf(agent, "set_title", { title: "y" }, { ...t, changeProposalId: "chg_ok" }), ctxOf(agent, t))).toMatchObject({ ok: true });
    expect(changes.markApplied).toHaveBeenCalledTimes(1);
    expect(await gate.call(callOf(agent, "set_title", { title: "z" }, { taskId: "tsk_2", changeProposalId: "chg_ok" }), ctxOf(agent, { taskId: "tsk_2" }))).toMatchObject({ gate: "missing-evidence" });
  });

  it("does not mark a change applied when the call failed, and takes the proposal id from the input field", async () => {
    const records = [ChangeRecord.parse({ ...base, id: "chg_1", status: "proposed" })];
    const changes = ledger(records);
    const { gate } = setup({ extra: { changes } });
    let fail = true;
    const handler = vi.fn(async (input: Record<string, unknown>) => {
      if (fail) throw new Error("site down");
      return input;
    });
    gate.register(tool("set_title", { action: "publish", requiresChangeProposal: true, inputSchema: { type: "object", properties: { title: { type: "string" } }, additionalProperties: false } }), handler);
    expect(await gate.call(callOf(agent, "set_title", { title: "x", [CHANGE_PROPOSAL_FIELD]: "chg_1" }), ctxOf(agent))).toMatchObject({ ok: false, gate: "allowed" });
    expect(changes.markApplied).not.toHaveBeenCalled();
    fail = false;
    expect(await gate.call(callOf(agent, "set_title", { title: "x", [CHANGE_PROPOSAL_FIELD]: "chg_1" }), ctxOf(agent))).toMatchObject({ ok: true, output: { title: "x" } });
    expect(changes.markApplied).toHaveBeenCalledWith("chg_1");
  });

  it("fails closed without a change ledger", async () => {
    const { gate } = setup();
    const handler = vi.fn(ok);
    gate.register(tool("set_title", { action: "publish", requiresChangeProposal: true }), handler);
    expect(await gate.call(callOf(agent, "set_title", {}, { changeProposalId: "chg_ok" }), ctxOf(agent))).toMatchObject({ gate: "missing-evidence" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("puts the problem and expected effect of the change on the approval card", async () => {
    const changes = ledger([ChangeRecord.parse({ ...base, id: "chg_1", status: "proposed" })]);
    const { gate, approvals } = setup({ extra: { changes } });
    gate.register(tool("set_title", { action: "publish", requiresChangeProposal: true }), ok);
    const asking = makeAgent();
    const res = await gate.call(callOf(asking, "set_title", {}, { changeProposalId: "chg_1" }), ctxOf(asking));
    expect(res.gate).toBe("pending-approval");
    expect(approvals.get(res.approvalId!)?.explanation).toContain("CTR dropped 40% in 28 days");
    // The title says which change: the kind and the resource of the proposal it carries out.
    expect(approvals.get(res.approvalId!)?.title).toBe("SEO wil de titel of beschrijving van example.nl/kopen wijzigen");
  });

  it("shows the critic's verdict and reason on the approval card, so the person approves knowing it (run 2)", async () => {
    const reason = "Het effect is onzeker; behandel het als experiment en meet over 28 dagen.";
    const changes = ledger([ChangeRecord.parse({ ...base, id: "chg_1", status: "proposed", necessity: "questionable", necessityReason: reason })]);
    const { gate, approvals } = setup({ extra: { changes } });
    gate.register(tool("set_title", { action: "publish", requiresChangeProposal: true }), ok);
    const asking = makeAgent();
    const res = await gate.call(callOf(asking, "set_title", {}, { changeProposalId: "chg_1" }), ctxOf(asking));
    const card = approvals.get(res.approvalId!)!;
    expect(card.critic).toEqual({ necessity: "questionable", reason });
    expect(card.explanation).toContain(`Let op: de criticus twijfelt of deze wijziging nodig is. ${reason}`);
    expect(approvals.pending()[0]?.critic?.necessity).toBe("questionable");
  });
});

describe("tool gate: credentials and logins", () => {
  function withVault(extra: Partial<ToolGateDeps> = {}) {
    const dir = tempDir();
    dirs.push(dir);
    const { db, bus, seen } = makeBus();
    const audit = createAuditLog({ db });
    const vault = createVault({ db, dir, protector: fileProtector() });
    const gate = createToolGate({ db, events: bus, audit, approvals: createApprovalService({ db }), vault, ...extra });
    return { db, bus, seen, audit, vault, gate };
  }
  const login = (over: Partial<Login> = {}): Login => ({ id: "lgn_wp", label: "WordPress", service: "wordpress", kind: "api-key", status: "ok", allowedAgentIds: [], sites: [], concurrency: "parallel", createdAt: nowIso(), ...over });
  const connect = async (vault: SecurityVault, l: Login) => {
    vault.upsertLogin(l);
    await vault.setSecret(l.id, { apiKey: `${l.id}-key-1234567890` });
  };

  it("injects credentials for the handler only and keeps them out of output, events and audit", async () => {
    const { vault, gate, seen, audit } = withVault();
    vault.upsertLogin(login());
    await vault.setSecret("lgn_wp", { apiKey: "wp-key-1234567890", refresh: "1//refresh token+x/y" });
    let seenByHandler: Record<string, string> | undefined;
    gate.register(tool("wp_stats", { requiresLogin: "wordpress" }), async (_input, ctx) => {
      seenByHandler = ctx.credentials;
      return { debug: `called with key ${ctx.credentials?.apiKey}`, url: `https://api.example/?t=${encodeURIComponent(ctx.credentials?.refresh ?? "")}`, json: JSON.stringify(ctx.credentials) };
    });
    const stranger = makeAgent();
    expect(await gate.call(callOf(stranger, "wp_stats"), ctxOf(stranger))).toMatchObject({ gate: "denied" });

    const agent = makeAgent({ access: { tools: ["*"], logins: ["lgn_wp"] } });
    const res = await gate.call(callOf(agent, "wp_stats"), ctxOf(agent));
    expect(seenByHandler).toEqual({ apiKey: "wp-key-1234567890", refresh: "1//refresh token+x/y" });
    expect(res.ok).toBe(true);
    expect(JSON.stringify(res)).not.toContain("wp-key-1234567890");
    expect(JSON.stringify(res)).not.toContain(encodeURIComponent("1//refresh token+x/y"));
    expect(JSON.stringify(res)).not.toContain("refresh token");
    expect(JSON.stringify(seen)).not.toContain("wp-key-1234567890");
    expect(JSON.stringify(audit.list())).not.toContain("wp-key-1234567890");
    expect(audit.list().at(-1)?.data).toMatchObject({ loginId: "lgn_wp" });
  });

  it("an exclusive login runs one call at a time; the next one waits its turn", async () => {
    const { vault, gate } = withVault();
    await connect(vault, login({ concurrency: "exclusive", allowedAgentIds: ["agt_seo"] }));
    let active = 0;
    let peak = 0;
    gate.register(tool("wp_read", { requiresLogin: "wordpress" }), async () => {
      active++;
      peak = Math.max(peak, active);
      await tick(15);
      active--;
      return "ok";
    });
    const agent = makeAgent();
    const results = await Promise.all([1, 2, 3].map((n) => gate.call(callOf(agent, "wp_read", { n }), ctxOf(agent))));
    expect(results.map((r) => r.ok)).toEqual([true, true, true]);
    expect(peak).toBe(1);
  });

  it("max N caps parallel calls, and only one writer runs at a time next to the readers", async () => {
    const { vault, gate } = withVault();
    await connect(vault, login({ concurrency: { max: 2 }, allowedAgentIds: ["agt_seo"] }));
    let readers = 0;
    let writers = 0;
    let peakAll = 0;
    let peakWriters = 0;
    const track = (writer: boolean) => async () => {
      if (writer) writers++;
      else readers++;
      peakAll = Math.max(peakAll, readers + writers);
      peakWriters = Math.max(peakWriters, writers);
      await tick(15);
      if (writer) writers--;
      else readers--;
      return "ok";
    };
    gate.register(tool("wp_read", { requiresLogin: "wordpress" }), track(false));
    gate.register(tool("wp_write", { requiresLogin: "wordpress", action: "write" }), track(true));
    const agent = makeAgent({ autonomy: 3, access: { policy: FREE } });
    const calls = [
      gate.call(callOf(agent, "wp_read", { n: 1 }), ctxOf(agent)),
      gate.call(callOf(agent, "wp_write", { n: 2 }), ctxOf(agent)),
      gate.call(callOf(agent, "wp_write", { n: 3 }), ctxOf(agent)),
      gate.call(callOf(agent, "wp_read", { n: 4 }), ctxOf(agent)),
      gate.call(callOf(agent, "wp_read", { n: 5 }), ctxOf(agent)),
    ];
    expect((await Promise.all(calls)).every((r) => r.ok)).toBe(true);
    expect(peakAll).toBe(2);
    expect(peakWriters).toBe(1);
  });

  it("a call that cannot get a turn within its time limit is refused as busy", async () => {
    const { vault, gate } = withVault({ timeoutMs: 40 });
    await connect(vault, login({ concurrency: "exclusive", allowedAgentIds: ["agt_seo"] }));
    gate.register(tool("wp_slow", { requiresLogin: "wordpress", timeoutMs: 1_000 }), () => new Promise((r) => setTimeout(() => r("slow"), 120)));
    gate.register(tool("wp_quick", { requiresLogin: "wordpress" }), ok);
    const agent = makeAgent();
    const slow = gate.call(callOf(agent, "wp_slow"), ctxOf(agent));
    await tick(5);
    expect(await gate.call(callOf(agent, "wp_quick"), ctxOf(agent))).toMatchObject({ ok: false, gate: "denied", error: expect.stringContaining("busy") });
    expect(await slow).toMatchObject({ ok: true });
    expect(await gate.call(callOf(agent, "wp_quick"), ctxOf(agent))).toMatchObject({ ok: true });
  });

  it("uses a second account of the same service while the first is busy", async () => {
    const { vault, gate } = withVault();
    await connect(vault, login({ id: "lgn_a", concurrency: "exclusive", allowedAgentIds: ["agt_seo"] }));
    await connect(vault, login({ id: "lgn_b", concurrency: "exclusive", allowedAgentIds: ["agt_seo"] }));
    const used: string[] = [];
    gate.register(tool("wp_read", { requiresLogin: "wordpress" }), async (_input, ctx) => {
      used.push(ctx.credentials!.apiKey!);
      await tick(15);
      return "ok";
    });
    const agent = makeAgent();
    await Promise.all([gate.call(callOf(agent, "wp_read", { n: 1 }), ctxOf(agent)), gate.call(callOf(agent, "wp_read", { n: 2 }), ctxOf(agent))]);
    expect(used.sort()).toEqual(["lgn_a-key-1234567890", "lgn_b-key-1234567890"]);
  });

  it("the kill switch also stops calls waiting for a login", async () => {
    const { vault, gate } = withVault();
    await connect(vault, login({ concurrency: "exclusive", allowedAgentIds: ["agt_seo"] }));
    gate.register(tool("wp_slow", { requiresLogin: "wordpress" }), () => new Promise((r) => setTimeout(() => r("slow"), 200)));
    const agent = makeAgent();
    const first = gate.call(callOf(agent, "wp_slow", { n: 1 }), ctxOf(agent));
    const second = gate.call(callOf(agent, "wp_slow", { n: 2 }), ctxOf(agent));
    await tick(5);
    expect(gate.stopAll().aborted).toBe(2);
    expect(await first).toMatchObject({ gate: "denied" });
    expect(await second).toMatchObject({ gate: "denied", error: "stopped by the kill switch" });
  });
});

describe("tool gate: lookupCall", () => {
  it("finds gated calls of the same run or task, with the gate's own time, and nothing else", async () => {
    let now = new Date("2026-12-09T08:00:00Z");
    const { db, bus } = makeBus();
    const audit = createAuditLog({ db });
    const gate = createToolGate({ db, events: bus, audit, approvals: createApprovalService({ db }), now: () => now });
    gate.register(tool("gsc_query"), ok);
    gate.register(tool("boom"), async () => { throw new Error("no"); });
    const seenLookups: (RecordedCall | undefined)[] = [];
    gate.register(tool("task_report"), async (input, ctx: ToolContext) => {
      for (const id of input.refs as string[]) seenLookups.push(ctx.lookupCall(id));
      return "reported";
    });
    const agent = makeAgent();
    const a = callOf(agent, "gsc_query", { q: 1 }, { taskId: "tsk_1", at: "2020-01-01T00:00:00.000Z" });
    await gate.call(a, ctxOf(agent, { taskId: "tsk_1" }));
    now = new Date("2026-12-09T08:05:00Z");
    const failed = callOf(agent, "boom", {}, { taskId: "tsk_1" });
    await gate.call(failed, ctxOf(agent, { taskId: "tsk_1" }));
    const elsewhere = callOf(agent, "gsc_query", { q: 2 }, { runId: "run_x", taskId: "tsk_9" });
    await gate.call(elsewhere, ctxOf(agent, { runId: "run_x", taskId: "tsk_9" }));

    const later = { runId: "run_2", taskId: "tsk_1" };
    await gate.call(callOf(agent, "task_report", { refs: [a.id, failed.id, elsewhere.id, "tcl_unknown"] }, later), ctxOf(agent, later));
    expect(seenLookups).toEqual([
      { id: a.id, toolId: "gsc_query", runId: "run_1", taskId: "tsk_1", at: "2026-12-09T08:00:00.000Z", ok: true },
      { id: failed.id, toolId: "boom", runId: "run_1", taskId: "tsk_1", at: "2026-12-09T08:05:00.000Z", ok: false },
      undefined,
      undefined,
    ]);
  });
});

describe("tool gate: timeouts and failures", () => {
  it("times out a hanging tool and passes the abort signal to it", async () => {
    const { gate } = setup({ extra: { timeoutMs: 30 } });
    let aborted = false;
    gate.register(tool("hang"), (_input, ctx) => new Promise(() => { ctx.signal?.addEventListener("abort", () => { aborted = true; }); }));
    const agent = makeAgent();
    expect(await gate.call(callOf(agent, "hang"), ctxOf(agent))).toMatchObject({ ok: false, error: "tool call timed out" });
    expect(aborted).toBe(true);
  });

  it("a tool's own timeoutMs wins over the default", async () => {
    const { gate } = setup();
    gate.register(tool("hang", { timeoutMs: 20 }), () => new Promise(() => undefined));
    const agent = makeAgent();
    expect(await gate.call(callOf(agent, "hang"), ctxOf(agent))).toMatchObject({ ok: false, error: "tool call timed out" });
  });

  it("an unbounded timeout does not overflow into an instant timeout", async () => {
    const { gate } = setup({ extra: { timeoutMs: Number.POSITIVE_INFINITY } });
    gate.register(tool("short"), () => new Promise((resolve) => setTimeout(() => resolve("done"), 20)));
    const agent = makeAgent();
    expect(await gate.call(callOf(agent, "short"), ctxOf(agent))).toMatchObject({ ok: true, output: "done" });
  });

  it("reports a failing tool as an error, not a gate block", async () => {
    const { gate } = setup();
    gate.register(tool("boom"), async () => { throw new Error("upstream 500"); });
    const agent = makeAgent();
    expect(await gate.call(callOf(agent, "boom"), ctxOf(agent))).toMatchObject({ ok: false, gate: "allowed", error: "upstream 500" });
  });

  it("a ToolFailure is a failed call with its detail as output: traced, recorded and audited as not ok", async () => {
    const { gate, seen, audit } = setup();
    gate.register(tool("memory_save", { action: "internal" }), async () => {
      throw new ToolFailure("validUntil must be a date in the future", { success: false, code: "invalid" });
    });
    const lookups: (RecordedCall | undefined)[] = [];
    gate.register(tool("task_report", { action: "internal" }), async (input, ctx: ToolContext) => {
      lookups.push(ctx.lookupCall(input.ref as string));
      return "reported";
    });
    const agent = makeAgent();
    const call = callOf(agent, "memory_save", { content: "x" });
    const res = await gate.call(call, ctxOf(agent));
    expect(res).toMatchObject({ ok: false, gate: "allowed", error: "validUntil must be a date in the future", output: { success: false, code: "invalid" } });
    const traced = seen.find((e) => e.type === "run.tool.result" && e.data.callId === call.id);
    expect(traced?.data).toMatchObject({ ok: false, error: "validUntil must be a date in the future" });
    expect(audit.list().find((e) => e.action === "tool.call" && e.data.callId === call.id)?.data).toMatchObject({ ok: false });
    await gate.call(callOf(agent, "task_report", { ref: call.id }), ctxOf(agent));
    expect(lookups[0]).toMatchObject({ id: call.id, ok: false });
  });

  it("respects the caller's abort signal", async () => {
    const { gate } = setup();
    gate.register(tool("slow"), () => new Promise((resolve) => setTimeout(() => resolve("late"), 5_000)));
    const agent = makeAgent();
    const ctl = new AbortController();
    const p = gate.call(callOf(agent, "slow"), ctxOf(agent, { signal: ctl.signal }));
    await tick(5);
    ctl.abort();
    expect(await p).toMatchObject({ ok: false, error: "aborted" });
  });

  it("a doing-nothing turn leaves no trace beyond its own calls: no cards, no grants, no spend", async () => {
    const { db } = makeBus();
    const budget = createBudgetService({ db });
    const { gate, approvals } = setup({ db, extra: { budget } });
    gate.register(tool("task_report"), ok);
    const agent = makeAgent({ autonomy: 1 });
    expect(await callDecided(gate, approvals, callOf(agent, "task_report", { outcome: "nothing-needed" }), ctxOf(agent))).toMatchObject({ ok: true, gate: "allowed" });
    expect(approvals.pending()).toEqual([]);
    expect(gate.grants()).toEqual([]);
    expect(budget.spent({ period: "day" })).toBe(0);
  });
});
