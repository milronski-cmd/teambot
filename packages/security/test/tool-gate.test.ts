import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ChangeRecord, newId, nowIso, type AgentDefinition, type ChangeLedger, type ToolCall, type ToolDescriptor, type ToolHandler } from "@teambot/contracts";
import { Db } from "@teambot/store";
import {
  createApprovalService,
  createAuditLog,
  createBudgetService,
  createToolGate,
  createVault,
  fileProtector,
  type GlobalPolicy,
  type SecurityApprovalService,
  type ToolGateDeps,
} from "../src/index.ts";
import { makeAgent, makeBus, tempDir, tick } from "./helpers.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tool(id: string, over: Partial<ToolDescriptor> = {}): ToolDescriptor {
  return { id, name: id, description: `${id} tool`, inputSchema: {}, capabilities: [], action: "read", source: "core", requiresChangeProposal: false, deferred: false, ...over };
}

function setup(opts: { policy?: GlobalPolicy; db?: Db; extra?: Partial<ToolGateDeps> } = {}) {
  const { db, bus, seen } = makeBus(opts.db);
  const audit = createAuditLog({ db });
  const approvals = createApprovalService({ db, events: bus, audit });
  const gate = createToolGate({ db, events: bus, audit, approvals, ...(opts.policy ? { policy: opts.policy } : {}), ...opts.extra });
  return { db, bus, seen, audit, approvals, gate };
}

function callOf(agent: AgentDefinition, toolId: string, input: Record<string, unknown> = {}, over: Partial<ToolCall> = {}): ToolCall {
  return { id: newId("tcl"), runId: "run_1", agentId: agent.id, toolId, input, at: nowIso(), ...over };
}

const ctxOf = (agent: AgentDefinition, over: { runId?: string; taskId?: string; signal?: AbortSignal } = {}) => ({ agent, runId: over.runId ?? "run_1", ...over });

/** Approves the next approval that appears, the way a person would on the phone. */
function approveNext(approvals: SecurityApprovalService, approve: boolean, scope: "once" | "task" | "always-for-agent" = "once") {
  return (async () => {
    for (let i = 0; i < 200; i++) {
      const p = approvals.pending()[0];
      if (p) return approvals.decide(p.id, approve, scope, "phone");
      await tick(2);
    }
    throw new Error("no approval appeared");
  })();
}

const ok: ToolHandler = async (input) => ({ echo: input });

describe("tool gate: visibility", () => {
  it("filters by access list, mcp server, exclusions, deferral, never-policy and disabled agents", () => {
    const { gate } = setup();
    gate.register(tool("web_fetch"), ok);
    gate.register(tool("mcp:gsc:query", { source: "mcp:gsc" }), ok);
    gate.register(tool("mcp:wp:publish", { source: "mcp:wp", action: "publish" }), ok);
    gate.register(tool("shell", { action: "system-change" }), ok);
    gate.register(tool("big_search", { deferred: true }), ok);

    const ids = (a: AgentDefinition) => gate.toolsFor(a).map((d) => d.id).sort();
    expect(ids(makeAgent({ access: { tools: ["*", "!shell"] } }))).toEqual(["mcp:gsc:query", "mcp:wp:publish", "web_fetch"]);
    expect(ids(makeAgent({ access: { tools: ["mcp:gsc", "web_fetch"] } }))).toEqual(["mcp:gsc:query", "web_fetch"]);
    expect(ids(makeAgent({ access: { tools: [] } }))).toEqual([]);
    expect(ids(makeAgent({ access: { tools: ["*"], policy: { read: "always", write: "ask", publish: "never", "spend-money": "ask", "message-people": "ask", "system-change": "never" } } }))).toEqual(["mcp:gsc:query", "web_fetch"]);
    expect(ids(makeAgent({ enabled: false }))).toEqual([]);
    expect(gate.search(makeAgent(), "big search").map((d) => d.id)).toEqual(["big_search"]);
  });

  it("hides tools whose login is missing, not permitted or expired", () => {
    const dir = tempDir();
    dirs.push(dir);
    const { db, bus, seen } = makeBus();
    const audit = createAuditLog({ db });
    const vault = createVault({ db, dir, protector: fileProtector(), events: bus });
    const gate = createToolGate({ db, events: bus, audit, approvals: createApprovalService({ db }), vault });
    gate.register(tool("gsc_query", { requiresLogin: "google-search-console" }), ok);
    const agent = makeAgent();
    expect(gate.toolsFor(agent)).toEqual([]);
    vault.upsertLogin({ id: "lgn_gsc", label: "GSC", service: "google-search-console", kind: "oauth", status: "ok", allowedAgentIds: ["agt_other"], sites: [], concurrency: "parallel", createdAt: nowIso() });
    expect(gate.toolsFor(agent)).toEqual([]);
    vault.upsertLogin({ ...vault.logins()[0]!, allowedAgentIds: [agent.id] });
    expect(gate.toolsFor(agent).map((d) => d.id)).toEqual(["gsc_query"]);
    vault.upsertLogin({ ...vault.logins()[0]!, status: "expired" });
    expect(gate.toolsFor(agent)).toEqual([]);
    expect(seen.filter((e) => e.type === "login.status").map((e) => (e.data as { status: string }).status)).toEqual(["ok", "expired"]);
  });
});

describe("tool gate: policy", () => {
  it("runs an allowed read, with call/result events and one audit entry", async () => {
    const { gate, seen, audit } = setup();
    gate.register(tool("web_fetch"), ok);
    const agent = makeAgent();
    const res = await gate.call(callOf(agent, "web_fetch", { url: "https://example.com" }), ctxOf(agent));
    expect(res).toMatchObject({ ok: true, gate: "allowed", output: { echo: { url: "https://example.com" } } });
    expect(seen.map((e) => e.type)).toEqual(["run.tool.call", "run.tool.result"]);
    const entries = audit.list();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ actor: `agent:${agent.id}`, action: "tool.call", subject: "web_fetch", data: { gate: "allowed", ok: true } });
    expect(audit.verify()).toEqual({ ok: true });
  });

  it("denies unknown tools, tools outside the access list and calls for another agent", async () => {
    const { gate, audit } = setup();
    gate.register(tool("web_fetch"), ok);
    const agent = makeAgent({ access: { tools: ["memory_search"] } });
    expect(await gate.call(callOf(agent, "nope"), ctxOf(agent))).toMatchObject({ ok: false, gate: "denied" });
    expect(await gate.call(callOf(agent, "web_fetch"), ctxOf(agent))).toMatchObject({ ok: false, gate: "denied" });
    const other = makeAgent({ id: "agt_other" });
    expect(await gate.call(callOf(other, "web_fetch"), ctxOf(agent))).toMatchObject({ ok: false, gate: "denied" });
    expect(audit.list().map((e) => e.data.gate)).toEqual(["denied", "denied", "denied"]);
  });

  it("never wins: a global never overrides an agent's always", async () => {
    const { gate } = setup({ policy: { actions: { publish: "never" } } });
    const handler = vi.fn(ok);
    gate.register(tool("wp_publish", { action: "publish" }), handler);
    const agent = makeAgent({ autonomy: 3, access: { policy: { read: "always", write: "always", publish: "always", "spend-money": "always", "message-people": "always", "system-change": "always" } } });
    expect(await gate.call(callOf(agent, "wp_publish"), ctxOf(agent))).toMatchObject({ ok: false, gate: "denied" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("capability labels imply actions: a 'read' tool that costs money follows the spend-money policy", async () => {
    const { gate } = setup();
    gate.register(tool("buy_domain", { action: "read", capabilities: ["costs-money"] }), ok);
    const agent = makeAgent({ access: { policy: { read: "always", write: "always", publish: "always", "spend-money": "never", "message-people": "always", "system-change": "always" } } });
    expect(await gate.call(callOf(agent, "buy_domain"), ctxOf(agent))).toMatchObject({ gate: "denied" });
  });

  it("global never-list blocks a tool for everyone", async () => {
    const { gate } = setup({ policy: { denyTools: ["mcp:bank"] } });
    gate.register(tool("mcp:bank:transfer", { source: "mcp:bank" }), ok);
    const agent = makeAgent();
    expect(gate.toolsFor(agent)).toEqual([]);
    expect(await gate.call(callOf(agent, "mcp:bank:transfer"), ctxOf(agent))).toMatchObject({ gate: "denied" });
  });

  it("autonomy 0 (advise only) may read but never write", async () => {
    const { gate } = setup();
    gate.register(tool("read_page"), ok);
    gate.register(tool("write_page", { action: "write" }), ok);
    const agent = makeAgent({ autonomy: 0, access: { policy: { read: "always", write: "always", publish: "always", "spend-money": "always", "message-people": "always", "system-change": "always" } } });
    expect(gate.toolsFor(agent).map((d) => d.id)).toEqual(["read_page"]);
    expect(await gate.call(callOf(agent, "write_page"), ctxOf(agent))).toMatchObject({ gate: "denied" });
  });
});

describe("tool gate: approvals", () => {
  it("asks, runs once approved, and asks again for the next call with scope once", async () => {
    const { gate, approvals } = setup();
    const handler = vi.fn(ok);
    gate.register(tool("write_file", { action: "write" }), handler);
    const agent = makeAgent();
    const decided = approveNext(approvals, true, "once");
    const res = await gate.call(callOf(agent, "write_file", { path: "a.md" }), ctxOf(agent));
    const approval = await decided;
    expect(res).toMatchObject({ ok: true, gate: "allowed" });
    expect(approval.title).toBe("SEO wil write_file gebruiken");
    expect(approval.payload).toMatchObject({ source: "tool-gate", toolId: "write_file", input: { path: "a.md" } });
    expect(handler).toHaveBeenCalledTimes(1);

    const again = approveNext(approvals, false, "once");
    expect(await gate.call(callOf(agent, "write_file", { path: "b.md" }), ctxOf(agent))).toMatchObject({ ok: false, gate: "denied" });
    await again;
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("scope task covers the rest of the task only", async () => {
    const { gate, approvals } = setup();
    gate.register(tool("write_file", { action: "write" }), ok);
    const agent = makeAgent();
    const d = approveNext(approvals, true, "task");
    expect(await gate.call(callOf(agent, "write_file", { n: 1 }, { taskId: "tsk_1" }), ctxOf(agent, { taskId: "tsk_1" }))).toMatchObject({ ok: true });
    await d;
    expect(await gate.call(callOf(agent, "write_file", { n: 2 }, { taskId: "tsk_1" }), ctxOf(agent, { taskId: "tsk_1" }))).toMatchObject({ ok: true });
    expect(approvals.pending()).toHaveLength(0);
    const other = gate.call(callOf(agent, "write_file", { n: 3 }, { taskId: "tsk_2" }), ctxOf(agent, { taskId: "tsk_2" }));
    await tick(10);
    expect(approvals.pending()).toHaveLength(1);
    approvals.decide(approvals.pending()[0]!.id, false, "once", "dashboard");
    expect(await other).toMatchObject({ ok: false, gate: "denied" });
  });

  it("always-for-agent is remembered across a restart and can be revoked", async () => {
    const db = Db.memory();
    const first = setup({ db });
    first.gate.register(tool("write_file", { action: "write" }), ok);
    const agent = makeAgent();
    const d = approveNext(first.approvals, true, "always-for-agent");
    expect(await first.gate.call(callOf(agent, "write_file"), ctxOf(agent))).toMatchObject({ ok: true });
    await d;

    const second = setup({ db });
    second.gate.register(tool("write_file", { action: "write" }), ok);
    expect(await second.gate.call(callOf(agent, "write_file", {}, { runId: "run_2" }), ctxOf(agent, { runId: "run_2" }))).toMatchObject({ ok: true });
    expect(second.approvals.pending()).toHaveLength(0);
    const [grant] = second.gate.grants(agent.id);
    expect(grant).toMatchObject({ effect: "allow", scope: "always-for-agent" });
    expect(second.gate.revokeGrant(grant!.id)).toBe(true);
    const p = second.gate.call(callOf(agent, "write_file", {}, { runId: "run_3" }), ctxOf(agent, { runId: "run_3" }));
    await tick(10);
    expect(second.approvals.pending()).toHaveLength(1);
    second.approvals.decide(second.approvals.pending()[0]!.id, false, "always-for-agent", "phone");
    expect(await p).toMatchObject({ gate: "denied" });
    expect(second.gate.toolsFor(agent)).toEqual([]);
  });

  it("does not spam the person: an identical denied call is refused without a new card", async () => {
    const { gate, approvals, seen } = setup();
    gate.register(tool("send_mail", { action: "message-people" }), ok);
    const agent = makeAgent();
    const d = approveNext(approvals, false, "once");
    await gate.call(callOf(agent, "send_mail", { to: "x@example.com" }), ctxOf(agent));
    await d;
    expect(await gate.call(callOf(agent, "send_mail", { to: "x@example.com" }), ctxOf(agent))).toMatchObject({ gate: "denied" });
    expect(seen.filter((e) => e.type === "approval.requested")).toHaveLength(1);
  });

  it("return mode answers pending-approval at once and lets the same call through after approval (restart-safe)", async () => {
    const db = Db.memory();
    const { gate, approvals } = setup({ db, extra: { approvalWait: "return" } });
    const handler = vi.fn(ok);
    gate.register(tool("publish", { action: "publish" }), handler);
    const agent = makeAgent();
    const first = await gate.call(callOf(agent, "publish", { page: "/kopen" }), ctxOf(agent));
    expect(first).toMatchObject({ ok: false, gate: "pending-approval" });
    const approvalId = (first.output as { approvalId: string }).approvalId;
    expect((await gate.call(callOf(agent, "publish", { page: "/kopen" }), ctxOf(agent))).gate).toBe("pending-approval");
    expect(approvals.pending()).toHaveLength(1);

    const restarted = setup({ db, extra: { approvalWait: "return" } });
    restarted.gate.register(tool("publish", { action: "publish" }), handler);
    restarted.approvals.decide(approvalId, true, "once", "phone");
    expect(await restarted.gate.call(callOf(agent, "publish", { page: "/kopen" }), ctxOf(agent))).toMatchObject({ ok: true });
    expect(handler).toHaveBeenCalledTimes(1);
    expect((await restarted.gate.call(callOf(agent, "publish", { page: "/kopen" }), ctxOf(agent))).gate).toBe("pending-approval");
  });
});

describe("tool gate: Rule of Two", () => {
  const free = { read: "always", write: "always", publish: "always", "spend-money": "always", "message-people": "always", "system-change": "always" } as const;

  it("asks when untrusted input and sensitive data meet an external effect in one task", async () => {
    const { gate, approvals } = setup();
    gate.register(tool("web_fetch", { capabilities: ["reads-untrusted"] }), ok);
    gate.register(tool("crm_read", { capabilities: ["sensitive-data"] }), ok);
    gate.register(tool("send_mail", { action: "message-people", capabilities: ["messages-people"] }), ok);
    const agent = makeAgent({ autonomy: 3, access: { policy: free } });
    const task = { taskId: "tsk_1" };

    expect(await gate.call(callOf(agent, "crm_read", {}, task), ctxOf(agent, task))).toMatchObject({ ok: true });
    expect(await gate.call(callOf(agent, "send_mail", { to: "a" }, task), ctxOf(agent, task))).toMatchObject({ ok: true });
    expect(approvals.pending()).toHaveLength(0);

    expect(await gate.call(callOf(agent, "web_fetch", {}, task), ctxOf(agent, task))).toMatchObject({ ok: true });
    const d = approveNext(approvals, true, "always-for-agent");
    expect(await gate.call(callOf(agent, "send_mail", { to: "b" }, task), ctxOf(agent, task))).toMatchObject({ ok: true });
    const approval = await d;
    expect(approval.payload).toMatchObject({ ruleOfTwo: true });
    expect(approval.explanation).toContain("Rule of Two");

    const other = { taskId: "tsk_2" };
    await gate.call(callOf(agent, "web_fetch", {}, other), ctxOf(agent, other));
    await gate.call(callOf(agent, "crm_read", {}, other), ctxOf(agent, other));
    const p = gate.call(callOf(agent, "send_mail", { to: "c" }, other), ctxOf(agent, other));
    await tick(10);
    expect(approvals.pending()).toHaveLength(1);
    approvals.decide(approvals.pending()[0]!.id, false, "once", "phone");
    expect(await p).toMatchObject({ gate: "denied" });
  });
});

describe("tool gate: budget, change proposals, credentials", () => {
  it("refuses over budget and books reported tool cost", async () => {
    const { db } = makeBus();
    const agent = makeAgent({ budget: { usdPerDay: 1 } });
    const budget = createBudgetService({ db, agents: { get: () => agent, teams: () => [] } });
    const { gate } = setup({ db, extra: { budget } });
    gate.register(tool("paid_api", { capabilities: [] }), async (_input, ctx) => {
      (ctx as unknown as { reportCost(n: number): void }).reportCost(0.75);
      return "done";
    });
    expect(await gate.call(callOf(agent, "paid_api"), ctxOf(agent))).toMatchObject({ ok: true, costUsd: 0.75 });
    expect(budget.spent({ agentId: agent.id, period: "day" })).toBe(0.75);
    expect(await gate.call(callOf(agent, "paid_api"), ctxOf(agent))).toMatchObject({ ok: true });
    expect(await gate.call(callOf(agent, "paid_api"), ctxOf(agent))).toMatchObject({ ok: false, gate: "over-budget" });
  });

  it("requires a valid change proposal for tools that change the outside world", async () => {
    const records: ChangeRecord[] = [];
    const ledger: ChangeLedger = {
      propose: async () => { throw new Error("unused"); },
      markApplied: vi.fn((id: string) => {
        const r = records.find((x) => x.id === id)!;
        r.status = "applied";
        return r;
      }),
      evaluate: async () => { throw new Error("unused"); },
      list: () => records,
    };
    const agent = makeAgent({ autonomy: 3, access: { policy: { read: "always", write: "always", publish: "always", "spend-money": "ask", "message-people": "ask", "system-change": "ask" } } });
    const base = {
      resource: "site:example.nl/page:/kopen", kind: "page-meta", problem: "CTR dropped 40% in 28 days", expectedEffect: "CTR back to 3%",
      evidence: [{ claim: "CTR 1.8%", source: { kind: "api", at: nowIso() } }], metric: "gsc:ctr page=/kopen 28d", measureAfterDays: 28, rollbackPlan: "restore old title",
      agentId: agent.id, createdAt: nowIso(),
    };
    records.push(
      ChangeRecord.parse({ ...base, id: "chg_ok", status: "proposed" }),
      ChangeRecord.parse({ ...base, id: "chg_cool", status: "rejected", rejectionReason: "cooldown", cooldownUntil: new Date(Date.now() + 86_400_000).toISOString() }),
      ChangeRecord.parse({ ...base, id: "chg_other", status: "proposed", agentId: "agt_other" }),
    );
    const handler = vi.fn(ok);
    const { gate } = setup({ extra: { changes: ledger } });
    gate.register(tool("set_title", { action: "publish", requiresChangeProposal: true }), handler);

    expect(await gate.call(callOf(agent, "set_title"), ctxOf(agent))).toMatchObject({ gate: "missing-evidence" });
    expect(await gate.call(callOf(agent, "set_title", {}, { changeProposalId: "chg_cool" }), ctxOf(agent))).toMatchObject({ gate: "cooldown" });
    expect(await gate.call(callOf(agent, "set_title", {}, { changeProposalId: "chg_other" }), ctxOf(agent))).toMatchObject({ gate: "missing-evidence" });
    expect(await gate.call(callOf(agent, "set_title", {}, { changeProposalId: "chg_none" }), ctxOf(agent))).toMatchObject({ gate: "missing-evidence" });
    expect(handler).not.toHaveBeenCalled();
    expect(await gate.call(callOf(agent, "set_title", { title: "x" }, { changeProposalId: "chg_ok" }), ctxOf(agent))).toMatchObject({ ok: true, gate: "allowed" });
    expect(ledger.markApplied).toHaveBeenCalledWith("chg_ok");

    const noLedger = setup();
    noLedger.gate.register(tool("set_title", { action: "publish", requiresChangeProposal: true }), handler);
    expect(await noLedger.gate.call(callOf(agent, "set_title", {}, { changeProposalId: "chg_ok" }), ctxOf(agent))).toMatchObject({ gate: "missing-evidence" });
  });

  it("injects credentials for the handler only and keeps them out of output, events and audit", async () => {
    const dir = tempDir();
    dirs.push(dir);
    const { db, bus, seen } = makeBus();
    const audit = createAuditLog({ db });
    const vault = createVault({ db, dir, protector: fileProtector() });
    vault.upsertLogin({ id: "lgn_wp", label: "WordPress", service: "wordpress", kind: "api-key", status: "ok", allowedAgentIds: [], sites: [], concurrency: "parallel", createdAt: nowIso() });
    await vault.setSecret("lgn_wp", { apiKey: "wp-key-1234567890", refresh: "1//refresh token+x/y" });
    const gate = createToolGate({ db, events: bus, audit, approvals: createApprovalService({ db }), vault });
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
});

describe("tool gate: timeouts and kill switch", () => {
  it("times out a hanging tool and passes the abort signal to it", async () => {
    const { gate } = setup({ extra: { timeoutMs: 30 } });
    let aborted = false;
    gate.register(tool("hang"), (_input, ctx) => new Promise(() => { ctx.signal?.addEventListener("abort", () => { aborted = true; }); }));
    const agent = makeAgent();
    const res = await gate.call(callOf(agent, "hang"), ctxOf(agent));
    expect(res).toMatchObject({ ok: false, error: "tool call timed out" });
    expect(aborted).toBe(true);
  });

  it("reports a failing tool as an error, not a gate block", async () => {
    const { gate } = setup();
    gate.register(tool("boom"), async () => { throw new Error("upstream 500"); });
    const agent = makeAgent();
    expect(await gate.call(callOf(agent, "boom"), ctxOf(agent))).toMatchObject({ ok: false, gate: "allowed", error: "upstream 500" });
  });

  it("stopAll aborts running calls and approval waits, and holds new calls until resumed", async () => {
    const { gate, approvals, audit } = setup();
    gate.register(tool("slow"), (_input, ctx) => new Promise((resolve) => setTimeout(() => resolve("late"), 5_000)).finally(() => ctx.signal));
    gate.register(tool("write_file", { action: "write" }), ok);
    gate.register(tool("read"), ok);
    const agent = makeAgent();
    const running = gate.call(callOf(agent, "slow"), ctxOf(agent));
    const waiting = gate.call(callOf(agent, "write_file"), ctxOf(agent));
    await tick(10);
    expect(approvals.pending()).toHaveLength(1);
    expect(gate.stopAll({ reason: "hotkey" })).toEqual({ aborted: 2 });
    expect(await running).toMatchObject({ ok: false, gate: "denied", error: "stopped by the kill switch" });
    expect(await waiting).toMatchObject({ ok: false, gate: "denied" });
    expect(gate.halted()).toBe(true);
    expect(await gate.call(callOf(agent, "read"), ctxOf(agent))).toMatchObject({ gate: "denied" });
    gate.resumeAll();
    expect(await gate.call(callOf(agent, "read"), ctxOf(agent))).toMatchObject({ ok: true });
    expect(audit.list().map((e) => e.action)).toContain("gate.stop-all");
    expect(audit.verify()).toEqual({ ok: true });
  });

  it("an unbounded timeout does not overflow into an instant timeout", async () => {
    const { gate } = setup({ extra: { timeoutMs: Number.POSITIVE_INFINITY } });
    gate.register(tool("short"), () => new Promise((resolve) => setTimeout(() => resolve("done"), 20)));
    const agent = makeAgent();
    expect(await gate.call(callOf(agent, "short"), ctxOf(agent))).toMatchObject({ ok: true, output: "done" });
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
});
