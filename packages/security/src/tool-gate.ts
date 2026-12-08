import {
  ToolCall,
  ToolDescriptor,
  newId,
  type AgentDefinition,
  type Approval,
  type ApprovalService,
  type AuditLog,
  type BudgetService,
  type Capability,
  type ChangeLedger,
  type ChangeRecord,
  type EventBus,
  type Login,
  type ToolContext,
  type ToolGate,
  type ToolHandler,
  type ToolResult,
  type Vault,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { canonicalJson, sha256 } from "./canonical.ts";
import { t } from "./i18n.ts";
import {
  accessAllows,
  actionsOf,
  decide,
  globallyDenied,
  pickLogin,
  ruleOfTwoViolated,
  type GlobalPolicy,
} from "./policy.ts";
import { redactValues } from "./redact.ts";

export interface ToolGateDeps {
  db: Db;
  events: EventBus;
  audit: AuditLog;
  approvals: ApprovalService;
  budget?: BudgetService;
  /** Needed for tools with requiresLogin; without it those tools are hidden and refused. */
  vault?: Vault;
  /** Needed for tools with requiresChangeProposal; without it those tools are refused (fail closed). */
  changes?: ChangeLedger;
  policy?: GlobalPolicy | (() => GlobalPolicy);
  /** Per-call time limit (default 120 s). */
  timeoutMs?: number | ((tool: ToolDescriptor) => number);
  /**
   * "block" (default): call() waits for the person's decision (or expiry).
   * "return": call() returns gate "pending-approval" at once with { approvalId }; the same call made again after
   * the approval was given goes through (the engine parks the run on `approval:<id>` in the meantime).
   */
  approvalWait?: "block" | "return";
}

/** Context handed to handlers: the contract's ToolContext plus a way to report spend. */
// CONTRACT-PROPOSAL: ToolContext.reportCost(usd) so paid tools feed BudgetService and ToolResult.costUsd.
export interface GateToolContext extends ToolContext {
  reportCost(usd: number): void;
}

export interface Grant {
  id: string;
  agentId: string;
  toolId: string;
  effect: "allow" | "deny";
  scope: "task" | "always-for-agent";
  /** taskId (or runId when there is no task) for task grants, "*" for always-for-agent. */
  scopeKey: string;
  /** Granted while the Rule of Two applied; only such task grants cover later Rule-of-Two calls. */
  ruleOfTwo: boolean;
  approvalId?: string;
  createdAt: string;
}

export interface SecurityToolGate extends ToolGate {
  /** Kill switch: aborts every running call and approval wait; with hold (default) refuses new calls until resumeAll(). */
  stopAll(opts?: { hold?: boolean; reason?: string }): { aborted: number };
  resumeAll(): void;
  halted(): boolean;
  // CONTRACT-PROPOSAL: ToolGate.search(agent, query) — tool search over deferred tools.
  search(agent: AgentDefinition, query: string, limit?: number): ToolDescriptor[];
  descriptor(toolId: string): ToolDescriptor | undefined;
  grants(agentId?: string): Grant[];
  revokeGrant(id: string): boolean;
  /** Forget the Rule-of-Two taint of a finished task or run. */
  endRun(scopeId: string): void;
}

const MIGRATIONS = [
  `CREATE TABLE security_grants (
     id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, tool_id TEXT NOT NULL, effect TEXT NOT NULL, scope TEXT NOT NULL,
     scope_key TEXT NOT NULL, rule_of_two INTEGER NOT NULL, approval_id TEXT, created_at TEXT NOT NULL,
     UNIQUE (agent_id, tool_id, scope, scope_key, rule_of_two));
   CREATE TABLE security_gate_asks (
     approval_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, agent_id TEXT NOT NULL, tool_id TEXT NOT NULL,
     scope_key TEXT NOT NULL, rule_of_two INTEGER NOT NULL, created_at TEXT NOT NULL, consumed_at TEXT);
   CREATE INDEX security_gate_asks_fp ON security_gate_asks(fingerprint);`,
];

const DEFAULT_TIMEOUT_MS = 120_000;
/** setTimeout fires at once for delays above 2^31-1 ms, which would time out every call. */
const MAX_TIMER_MS = 2_147_483_647;
const MAX_TAINTED_SCOPES = 2000;
const TAINT: Capability[] = ["reads-untrusted", "sensitive-data"];
/** A decision on one exact call is reused (approved once, or denied) only this long; after that the person is asked again. */
const DECISION_REUSE_MS = 24 * 60 * 60 * 1000;

type Gate = ToolResult["gate"];
type Outcome = { gate: Gate; ok: boolean; output?: unknown; error?: string; costUsd?: number };

interface Registered {
  descriptor: ToolDescriptor;
  handler: ToolHandler;
}

interface CallState {
  reasons: string[];
  approvalId?: string;
  loginId?: string;
}

class GateAbort extends Error {
  readonly kind: "stopped" | "aborted" | "timeout";
  constructor(kind: "stopped" | "aborted" | "timeout") {
    super(kind === "timeout" ? "tool call timed out" : kind === "stopped" ? "stopped by the kill switch" : "aborted");
    this.kind = kind;
  }
}

/**
 * The one gate every tool call passes. Order of checks (deny wins, cheapest first): kill switch → registration →
 * access list → global never-list → remembered denials → policy "never" → login → change proposal → budget →
 * Rule of Two → approval. Every call, allowed or not, gets a run.tool.call/run.tool.result event and an audit entry.
 */
export function createToolGate(deps: ToolGateDeps): SecurityToolGate {
  const { db, events, audit, approvals } = deps;
  db.migrate("security.gate", MIGRATIONS);
  const tools = new Map<string, Registered>();
  const running = new Map<string, AbortController>();
  const taint = new Map<string, Set<Capability>>();
  let holding = false;

  const policy = (): GlobalPolicy => (typeof deps.policy === "function" ? deps.policy() : deps.policy) ?? {};
  const timeoutFor = (d: ToolDescriptor): number => {
    const v = typeof deps.timeoutMs === "function" ? deps.timeoutMs(d) : deps.timeoutMs;
    if (v === undefined || Number.isNaN(v) || v <= 0) return DEFAULT_TIMEOUT_MS;
    return Math.min(v, MAX_TIMER_MS);
  };
  const scopeKeyOf = (c: { taskId?: string | undefined; runId: string }): string => c.taskId ?? c.runId;

  // ── grants ─────────────────────────────────────────────────────────────────────────────
  interface GrantRow { id: string; agent_id: string; tool_id: string; effect: string; scope: string; scope_key: string; rule_of_two: number; approval_id: string | null; created_at: string }
  const toGrant = (r: GrantRow): Grant => ({
    id: r.id,
    agentId: r.agent_id,
    toolId: r.tool_id,
    effect: r.effect === "deny" ? "deny" : "allow",
    scope: r.scope === "task" ? "task" : "always-for-agent",
    scopeKey: r.scope_key,
    ruleOfTwo: r.rule_of_two === 1,
    ...(r.approval_id ? { approvalId: r.approval_id } : {}),
    createdAt: r.created_at,
  });

  const findGrants = (agentId: string, toolId: string, scopeKey: string): Grant[] =>
    db
      .all<GrantRow>(
        "SELECT * FROM security_grants WHERE agent_id = ? AND tool_id = ? AND ((scope = 'task' AND scope_key = ?) OR scope = 'always-for-agent')",
        [agentId, toolId, scopeKey],
      )
      .map(toGrant);

  const storeGrant = (g: Omit<Grant, "id" | "createdAt">): void => {
    db.run(
      `INSERT INTO security_grants (id, agent_id, tool_id, effect, scope, scope_key, rule_of_two, approval_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(agent_id, tool_id, scope, scope_key, rule_of_two) DO UPDATE SET effect = excluded.effect, approval_id = excluded.approval_id, created_at = excluded.created_at`,
      [newId("grt"), g.agentId, g.toolId, g.effect, g.scope, g.scopeKey, g.ruleOfTwo ? 1 : 0, g.approvalId ?? null, new Date().toISOString()],
    );
  };

  interface AskRow { approval_id: string; fingerprint: string; agent_id: string; tool_id: string; scope_key: string; rule_of_two: number; consumed_at: string | null }

  /** Turns a decided gate approval into remembered grants (idempotent). */
  const rememberDecision = (a: Approval): void => {
    if (a.status !== "approved" && a.status !== "denied") return;
    const ask = db.get<AskRow>("SELECT * FROM security_gate_asks WHERE approval_id = ?", [a.id]);
    if (!ask) return;
    const effect = a.status === "approved" ? "allow" : "deny";
    const base = { agentId: ask.agent_id, toolId: ask.tool_id, effect, approvalId: a.id } as const;
    if (a.scope === "always-for-agent") storeGrant({ ...base, scope: "always-for-agent", scopeKey: "*", ruleOfTwo: false });
    if (a.scope === "task" || (a.scope === "always-for-agent" && ask.rule_of_two === 1)) {
      storeGrant({ ...base, scope: "task", scopeKey: ask.scope_key, ruleOfTwo: ask.rule_of_two === 1 });
    }
  };

  const approvalStatus = async (id: string): Promise<Approval | undefined> => {
    const svc = approvals as ApprovalService & { get?: (id: string) => Approval | undefined };
    if (typeof svc.get === "function") return svc.get(id);
    const pending = approvals.pending().find((a) => a.id === id);
    if (pending) return pending;
    try {
      return await approvals.waitFor(id);
    } catch {
      return undefined;
    }
  };

  events.subscribe(
    (e) => {
      if (e.type !== "approval.resolved") return;
      void approvalStatus(e.data.id).then((a) => a && rememberDecision(a)).catch(() => undefined);
    },
    (e) => e.type === "approval.resolved" && (e.data as Approval).payload?.source === "tool-gate",
  );

  // ── visibility ─────────────────────────────────────────────────────────────────────────
  const alwaysDenied = (agentId: string, toolId: string, scopeKey = "\u0000"): boolean =>
    findGrants(agentId, toolId, scopeKey).some((g) => g.effect === "deny");

  const visibleTo = (agent: AgentDefinition, d: ToolDescriptor, logins: () => Login[]): boolean => {
    if (!accessAllows(agent.access?.tools ?? [], d)) return false;
    const p = policy();
    if (globallyDenied(p, d)) return false;
    if (decide(agent, d, p).decision === "never") return false;
    if (alwaysDenied(agent.id, d.id)) return false;
    if (d.requiresLogin && !pickLogin(logins(), d.requiresLogin, agent)) return false;
    return true;
  };

  const visibleTools = (agent: AgentDefinition): ToolDescriptor[] => {
    if (agent.enabled === false) return [];
    let cached: Login[] | undefined;
    const logins = (): Login[] => (cached ??= deps.vault?.logins() ?? []);
    return [...tools.values()].map((r) => r.descriptor).filter((d) => visibleTo(agent, d, logins));
  };

  // ── checks ─────────────────────────────────────────────────────────────────────────────
  const findChange = (id: string): ChangeRecord | undefined => {
    const ledger = deps.changes as (ChangeLedger & { get?: (id: string) => ChangeRecord | undefined }) | undefined;
    if (!ledger) return undefined;
    return typeof ledger.get === "function" ? ledger.get(id) : ledger.list().find((r) => r.id === id);
  };

  const checkChange = (call: ToolCall, agent: AgentDefinition): { outcome?: Outcome; record?: ChangeRecord } => {
    const fail = (gate: Gate, error: string): { outcome: Outcome } => ({ outcome: { gate, ok: false, error } });
    if (!deps.changes) return fail("missing-evidence", "this tool changes the outside world and needs a change proposal, but no change ledger is connected");
    if (!call.changeProposalId) return fail("missing-evidence", "this tool changes the outside world: propose the change first (reason, evidence, expected effect, metric) and pass changeProposalId");
    const record = findChange(call.changeProposalId);
    if (!record) return fail("missing-evidence", `change proposal ${call.changeProposalId} not found`);
    if (record.agentId !== agent.id && !(call.taskId && record.taskId === call.taskId)) {
      return fail("missing-evidence", `change proposal ${record.id} belongs to another agent and task`);
    }
    if (record.status === "rejected") {
      const coolingDown = record.cooldownUntil !== undefined && Date.parse(record.cooldownUntil) > Date.now();
      return fail(coolingDown ? "cooldown" : "missing-evidence", `change proposal ${record.id} was rejected: ${record.rejectionReason ?? "no reason given"}`);
    }
    if (record.status !== "proposed" && record.status !== "applied") {
      return fail("missing-evidence", `change proposal ${record.id} is ${record.status}; a new change needs a new proposal`);
    }
    return { record };
  };

  const taintOf = (scopeId: string): Set<Capability> => taint.get(scopeId) ?? new Set();
  const addTaint = (scopeId: string, caps: Capability[]): void => {
    const add = caps.filter((c) => TAINT.includes(c));
    if (add.length === 0) return;
    const set = taint.get(scopeId) ?? new Set<Capability>();
    for (const c of add) set.add(c);
    taint.delete(scopeId);
    taint.set(scopeId, set);
    while (taint.size > MAX_TAINTED_SCOPES) taint.delete(taint.keys().next().value!);
  };

  /** Data behind a login is treated as sensitive for the Rule of Two. */
  const effectiveCaps = (d: ToolDescriptor): Capability[] =>
    d.requiresLogin && !d.capabilities.includes("sensitive-data") ? [...d.capabilities, "sensitive-data"] : d.capabilities;

  // ── approvals ──────────────────────────────────────────────────────────────────────────
  const askForApproval = async (
    call: ToolCall,
    agent: AgentDefinition,
    d: ToolDescriptor,
    state: CallState,
    ruleOfTwo: boolean,
    record: ChangeRecord | undefined,
    signal: AbortSignal,
    retry = false,
  ): Promise<Outcome | undefined> => {
    const scopeKey = scopeKeyOf(call);
    const grants = findGrants(agent.id, d.id, scopeKey).filter((g) => g.effect === "allow");
    const granted = ruleOfTwo
      ? grants.find((g) => g.scope === "task" && g.ruleOfTwo)
      : grants.find((g) => g.scope === "always-for-agent" || g.scope === "task");
    if (granted) {
      state.reasons.push(`grant:${granted.scope}`);
      state.approvalId = granted.approvalId;
      return undefined;
    }

    const fingerprint = sha256(canonicalJson({ agentId: agent.id, toolId: d.id, input: call.input, scope: scopeKey, changeProposalId: call.changeProposalId }));
    let approvalId: string | undefined;
    const retire = (id: string): void => {
      db.run("UPDATE security_gate_asks SET consumed_at = ? WHERE approval_id = ? AND consumed_at IS NULL", [new Date().toISOString(), id]);
    };
    for (const ask of db.all<AskRow>("SELECT * FROM security_gate_asks WHERE fingerprint = ? AND consumed_at IS NULL ORDER BY created_at DESC", [fingerprint])) {
      const a = await approvalStatus(ask.approval_id);
      if (!a || a.status === "expired" || (a.decidedAt && Date.now() - Date.parse(a.decidedAt) > DECISION_REUSE_MS)) {
        retire(ask.approval_id);
        continue;
      }
      if (a.status === "denied") {
        state.approvalId = a.id;
        return { gate: "denied", ok: false, error: "the person denied this exact call; change the approach or ask them" };
      }
      approvalId = a.id;
      break;
    }

    if (!approvalId) {
      if (signal.aborted) throw abortKind(signal);
      const lang = agent.language;
      const whyKeys = [
        ...(state.reasons.some((r) => r.startsWith("autonomy-1")) ? ["why.autonomy"] : []),
        ...(state.reasons.some((r) => r.includes("policy")) ? ["why.policy"] : []),
        ...(ruleOfTwo ? ["why.ruleOfTwo"] : []),
      ];
      const why = [
        ...whyKeys.map((k) => t(lang, k)),
        ...(record ? [t(lang, "why.change", { problem: record.problem, effect: record.expectedEffect })] : []),
      ].join(" ");
      const a = approvals.request({
        agentId: agent.id,
        ...(call.runId ? { runId: call.runId } : {}),
        ...(call.taskId ? { taskId: call.taskId } : {}),
        kind: "tool-call",
        title: t(lang, "approval.title", { agent: agent.name, tool: d.name }),
        explanation: t(lang, "approval.explanation", {
          agent: agent.name,
          tool: d.name,
          actions: actionsOf(d).map((x) => t(lang, `action.${x}`)).join(", "),
          why,
        }),
        payload: {
          source: "tool-gate",
          toolId: d.id,
          callId: call.id,
          input: call.input,
          actions: actionsOf(d),
          capabilities: effectiveCaps(d),
          reasons: state.reasons,
          ruleOfTwo,
          ...(call.changeProposalId ? { changeProposalId: call.changeProposalId } : {}),
          fingerprint,
        },
      });
      db.run(
        "INSERT INTO security_gate_asks (approval_id, fingerprint, agent_id, tool_id, scope_key, rule_of_two, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [a.id, fingerprint, agent.id, d.id, scopeKey, ruleOfTwo ? 1 : 0, new Date().toISOString()],
      );
      approvalId = a.id;
    }
    state.approvalId = approvalId;

    let decided: Approval | undefined = await approvalStatus(approvalId);
    if (decided?.status === "pending") {
      if (deps.approvalWait === "return") {
        return { gate: "pending-approval", ok: false, output: { approvalId }, error: "waiting for the person's approval" };
      }
      try {
        decided = await approvals.waitFor(approvalId, signal);
      } catch {
        throw abortKind(signal);
      }
    }
    if (!decided) return { gate: "denied", ok: false, error: "approval not found" };
    rememberDecision(decided);
    if (decided.status === "approved") {
      const consumed = db.run("UPDATE security_gate_asks SET consumed_at = ? WHERE approval_id = ? AND consumed_at IS NULL", [new Date().toISOString(), approvalId]).changes > 0;
      if (!consumed && (decided.scope ?? "once") === "once") {
        if (retry) return { gate: "denied", ok: false, error: "approval was already used by another call" };
        return askForApproval(call, agent, d, state, ruleOfTwo, record, signal, true);
      }
      state.reasons.push(`approved:${decided.scope ?? "once"}`);
      return undefined;
    }
    if (decided.status === "expired") return { gate: "denied", ok: false, error: "the approval request expired without an answer" };
    return { gate: "denied", ok: false, error: "the person denied this call" };
  };

  let currentStop: AbortController = new AbortController();
  const abortKind = (signal: AbortSignal): GateAbort => {
    const reason: unknown = signal.reason;
    return reason instanceof GateAbort ? reason : new GateAbort("aborted");
  };

  // ── execution ──────────────────────────────────────────────────────────────────────────
  const execute = async (
    reg: Registered,
    call: ToolCall,
    ctx: Omit<ToolContext, "credentials">,
    credentials: Record<string, string> | undefined,
    signal: AbortSignal,
  ): Promise<{ output: unknown; costUsd: number }> => {
    let costUsd = 0;
    const handlerCtx: GateToolContext = {
      agent: ctx.agent,
      runId: ctx.runId,
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
      signal,
      ...(credentials ? { credentials: Object.freeze({ ...credentials }) } : {}),
      reportCost(usd: number) {
        if (typeof usd === "number" && Number.isFinite(usd) && usd > 0) costUsd += usd;
      },
    };
    const work = Promise.resolve().then(() => reg.handler(call.input, handlerCtx));
    work.catch(() => undefined);
    const output = await new Promise<unknown>((resolve, reject) => {
      if (signal.aborted) return reject(abortKind(signal));
      const onAbort = (): void => reject(abortKind(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      work.then(
        (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
        (e: unknown) => { signal.removeEventListener("abort", onAbort); reject(e); },
      );
    });
    return { output, costUsd };
  };

  const evaluate = async (
    call: ToolCall,
    ctx: Omit<ToolContext, "credentials">,
    state: CallState,
    ctl: AbortController,
  ): Promise<Outcome> => {
    const agent = ctx.agent;
    if (holding) return { gate: "denied", ok: false, error: "all agents are stopped (kill switch); the user has to resume" };
    if (call.agentId !== agent.id || call.runId !== ctx.runId) return { gate: "denied", ok: false, error: "tool call does not belong to this agent run" };
    if (agent.enabled === false) return { gate: "denied", ok: false, error: "agent is disabled" };
    const reg = tools.get(call.toolId);
    if (!reg) return { gate: "denied", ok: false, error: `unknown tool ${call.toolId}` };
    const d = reg.descriptor;
    if (!accessAllows(agent.access?.tools ?? [], d)) return { gate: "denied", ok: false, error: `agent has no access to ${d.id}` };
    const p = policy();
    if (globallyDenied(p, d)) return { gate: "denied", ok: false, error: `${d.id} is on the never list` };
    if (findGrants(agent.id, d.id, scopeKeyOf(call)).some((g) => g.effect === "deny")) {
      state.reasons.push("remembered-deny");
      return { gate: "denied", ok: false, error: "the person denied this tool for this agent" };
    }
    const verdict = decide(agent, d, p);
    state.reasons.push(...verdict.reasons);
    if (verdict.decision === "never") return { gate: "denied", ok: false, error: `policy forbids this action (${actionsOf(d).join(", ")})` };

    let login: Login | undefined;
    if (d.requiresLogin) {
      login = deps.vault ? pickLogin(deps.vault.logins(), d.requiresLogin, agent) : undefined;
      if (!login) return { gate: "denied", ok: false, error: `no usable login for ${d.requiresLogin}; the person has to (re)connect it` };
      state.loginId = login.id;
    }

    let record: ChangeRecord | undefined;
    if (d.requiresChangeProposal) {
      const res = checkChange(call, agent);
      if (res.outcome) return res.outcome;
      record = res.record;
    }

    if (deps.budget && !deps.budget.allow(agent.id)) return { gate: "over-budget", ok: false, error: "budget limit reached; work pauses until the budget allows it" };

    const scopeId = scopeKeyOf(call);
    const caps = effectiveCaps(d);
    const ruleOfTwo = ruleOfTwoViolated(caps, taintOf(scopeId));
    if (ruleOfTwo) state.reasons.push("rule-of-two");
    if (verdict.decision === "ask" || ruleOfTwo) {
      const blocked = await askForApproval(call, agent, d, state, ruleOfTwo, record, ctl.signal);
      if (blocked) return blocked;
      if (holding) return { gate: "denied", ok: false, error: "all agents are stopped (kill switch); the user has to resume" };
    }

    let credentials: Record<string, string> | undefined;
    if (login) {
      credentials = await deps.vault!.getSecret(login.id);
      if (!credentials) return { gate: "denied", ok: false, error: `login ${login.label} has no stored secret; the person has to connect it` };
    }

    const timer = setTimeout(() => ctl.abort(new GateAbort("timeout")), timeoutFor(d));
    try {
      addTaint(scopeId, caps);
      const { output, costUsd } = await execute(reg, call, ctx, credentials, ctl.signal);
      if (costUsd > 0) deps.budget?.record(agent.id, { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd }, call.runId);
      if (record?.status === "proposed") {
        try {
          deps.changes!.markApplied(record.id);
        } catch (err) {
          state.reasons.push(`mark-applied-failed:${(err as Error).message}`);
        }
      }
      return { gate: "allowed", ok: true, output: redactValues(output, Object.values(credentials ?? {})), costUsd };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const gate: Gate = err instanceof GateAbort && err.kind !== "timeout" ? "denied" : "allowed";
      return { gate, ok: false, error: redactValues(message, Object.values(credentials ?? {})) };
    } finally {
      clearTimeout(timer);
    }
  };

  const publish = (fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      console.error("[security] event publish failed", err);
    }
  };

  return {
    register(tool, handler) {
      const descriptor = ToolDescriptor.parse(tool);
      tools.set(descriptor.id, { descriptor, handler });
    },

    unregister(toolId) {
      tools.delete(toolId);
    },

    toolsFor(agent) {
      return visibleTools(agent).filter((d) => !d.deferred);
    },

    async call(rawCall, ctx) {
      const started = Date.now();
      const parsed = ToolCall.safeParse(rawCall);
      const callId = typeof rawCall?.id === "string" && rawCall.id.length >= 3 ? rawCall.id : newId("tcl");
      const state: CallState = { reasons: [] };
      const ctl = new AbortController();
      const links: (() => void)[] = [];
      const link = (s: AbortSignal | undefined, reason: () => unknown): void => {
        if (!s) return;
        if (s.aborted) return ctl.abort(reason());
        const fn = (): void => ctl.abort(reason());
        s.addEventListener("abort", fn, { once: true });
        links.push(() => s.removeEventListener("abort", fn));
      };
      link(currentStop.signal, () => new GateAbort("stopped"));
      link(ctx.signal, () => new GateAbort("aborted"));

      let outcome: Outcome;
      if (!parsed.success) {
        outcome = { gate: "denied", ok: false, error: "invalid tool call" };
      } else {
        const call = parsed.data;
        publish(() => events.publish({ type: "run.tool.call", agentId: call.agentId, runId: call.runId, ...(call.taskId ? { taskId: call.taskId } : {}), data: call }));
        running.set(callId, ctl);
        try {
          outcome = await evaluate(call, ctx, state, ctl);
        } catch (err) {
          outcome = err instanceof GateAbort
            ? { gate: err.kind === "timeout" ? "allowed" : "denied", ok: false, error: err.message }
            : { gate: "denied", ok: false, error: `gate error: ${err instanceof Error ? err.message : String(err)}` };
        } finally {
          running.delete(callId);
          for (const off of links) off();
        }
      }

      const result: ToolResult = {
        callId,
        ok: outcome.ok,
        ...(outcome.output !== undefined ? { output: outcome.output } : {}),
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        gate: outcome.gate,
        durationMs: Math.max(0, Date.now() - started),
        costUsd: outcome.costUsd ?? 0,
      };
      const agentId = parsed.success ? parsed.data.agentId : ctx.agent.id;
      const runId = parsed.success ? parsed.data.runId : ctx.runId;
      const taskId = parsed.success ? parsed.data.taskId : ctx.taskId;
      publish(() => events.publish({ type: "run.tool.result", agentId, runId, ...(taskId ? { taskId } : {}), data: result }));
      try {
        audit.append(`agent:${agentId}`, "tool.call", parsed.success ? parsed.data.toolId : String(rawCall?.toolId ?? "?"), {
          callId,
          runId,
          taskId,
          gate: result.gate,
          ok: result.ok,
          durationMs: result.durationMs,
          costUsd: result.costUsd,
          reasons: state.reasons,
          approvalId: state.approvalId,
          loginId: state.loginId,
          changeProposalId: parsed.success ? parsed.data.changeProposalId : undefined,
          inputSha256: parsed.success ? sha256(canonicalJson(parsed.data.input)) : undefined,
          error: result.error?.slice(0, 500),
        });
      } catch (err) {
        console.error("[security] audit append failed", err);
      }
      return result;
    },

    stopAll(opts = {}) {
      const hold = opts.hold ?? true;
      if (hold) holding = true;
      const aborted = running.size;
      const stop = currentStop;
      currentStop = new AbortController();
      stop.abort(new GateAbort("stopped"));
      try {
        audit.append("user", "gate.stop-all", undefined, { aborted, hold, reason: opts.reason });
      } catch (err) {
        console.error("[security] audit append failed", err);
      }
      publish(() => events.publish({ type: "system", data: { level: "warn", message: `kill switch: ${aborted} running tool call(s) stopped${hold ? ", new calls held" : ""}` } }));
      return { aborted };
    },

    resumeAll() {
      if (!holding) return;
      holding = false;
      try {
        audit.append("user", "gate.resume-all", undefined, {});
      } catch (err) {
        console.error("[security] audit append failed", err);
      }
      publish(() => events.publish({ type: "system", data: { level: "info", message: "kill switch released: tool calls allowed again" } }));
    },

    halted() {
      return holding;
    },

    search(agent, query, limit = 10) {
      const words = query.toLowerCase().split(/[^\p{L}\p{N}_:-]+/u).filter((w) => w.length > 1);
      if (words.length === 0) return [];
      return visibleTools(agent)
        .map((d) => {
          const hay = `${d.id} ${d.name} ${d.description}`.toLowerCase();
          return { d, score: words.reduce((s, w) => s + (hay.includes(w) ? 1 : 0), 0) };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.d.id.localeCompare(b.d.id))
        .slice(0, limit)
        .map((x) => x.d);
    },

    descriptor(toolId) {
      return tools.get(toolId)?.descriptor;
    },

    grants(agentId) {
      const rows = agentId
        ? db.all<GrantRow>("SELECT * FROM security_grants WHERE agent_id = ? ORDER BY created_at", [agentId])
        : db.all<GrantRow>("SELECT * FROM security_grants ORDER BY created_at");
      return rows.map(toGrant);
    },

    revokeGrant(id) {
      const removed = db.run("DELETE FROM security_grants WHERE id = ?", [id]).changes > 0;
      if (removed) {
        try {
          audit.append("user", "grant.revoked", id, {});
        } catch (err) {
          console.error("[security] audit append failed", err);
        }
      }
      return removed;
    },

    endRun(scopeId) {
      taint.delete(scopeId);
    },
  };
}
