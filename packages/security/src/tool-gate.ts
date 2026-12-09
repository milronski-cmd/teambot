import {
  allowedInChat,
  CHANGE_PROPOSAL_FIELD,
  CHAT_SCOPE_ERROR,
  ToolCall,
  ToolFailure,
  ToolDescriptor,
  actor,
  newId,
  systemClock,
  type AgentDefinition,
  type AgentRegistry,
  type Approval,
  type ApprovalService,
  type AuditLog,
  type BudgetService,
  type Capability,
  type ChangeLedger,
  type ChangeRecord,
  type Clock,
  type EventBus,
  type Locale,
  type Login,
  type RecordedCall,
  type ToolCallContext,
  type ToolContext,
  type ToolGate,
  type ToolCallDescriber,
  type ToolHandler,
  type ToolResult,
  type Vault,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import type { SecurityApprovalService } from "./approvals.ts";
import { callPhrase } from "./call-title.ts";
import { canonicalJson, sha256 } from "./canonical.ts";
import { t } from "./i18n.ts";
import { compileInputSchema, type CompiledInputSchema } from "./input-schema.ts";
import {
  actionsOf,
  decide,
  globallyDenied,
  platformTool,
  ruleOfTwoViolated,
  toolInAccess,
  usableLogins,
  writesThroughLogin,
  type GlobalPolicy,
} from "./policy.ts";
import { redactValues } from "./redact.ts";

export interface ToolGateDeps {
  db: Db;
  events: EventBus;
  audit: AuditLog;
  /** expire() lets the kill switch withdraw the cards of the calls it stops. */
  approvals: ApprovalService & Pick<SecurityApprovalService, "expire">;
  budget?: BudgetService;
  /** Needed for tools with requiresLogin; without it those tools are hidden and refused. */
  vault?: Pick<Vault, "logins" | "getSecret">;
  /** Needed for tools with requiresChangeProposal; without it those tools are refused (fail closed). */
  changes?: Pick<ChangeLedger, "authorize" | "markApplied" | "get">;
  /**
   * The stored agent definitions. With it every call is checked against the agent as stored now (access, logins,
   * policy, autonomy, enabled), so a change during a run applies at once and an unknown agent is refused.
   */
  agents?: Pick<AgentRegistry, "get">;
  /** Settings.security.denyTools and the installation-wide action policy; a getter so changes apply without restart. */
  policy?: GlobalPolicy | (() => GlobalPolicy);
  /** Time limit for tools without their own ToolDescriptor.timeoutMs (default 120 s). */
  timeoutMs?: number;
  /**
   * Settings.locale, read when the text is written: the language of the approval cards. The person reads these, so they follow
   * the dashboard's language, not the agent's (CONTRACT-DECISIONS section 16). Default "nl".
   */
  locale?: () => Locale;
  now?: Clock;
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

/** Cut-off timestamps for SecurityToolGate.prune; a table without a cut-off is left alone. */
export interface GatePruneCutoffs {
  /** Approval requests of the gate (one per exact call) created before this. */
  asks?: string;
  /** Task-scoped grants created before this (always-for-agent grants stay until revoked). */
  taskGrants?: string;
  /** Recorded calls (ToolContext.lookupCall) finished before this. */
  calls?: string;
  /** Rule-of-Two memory of tasks and runs last touched before this. */
  taint?: string;
}

export interface SecurityToolGate extends ToolGate {
  /**
   * Kill switch: aborts every running call, withdraws (expires) the pending approval cards of the stopped calls and
   * any approved-but-unused ones, and refuses new calls until resumeAll(). The halt survives a restart.
   * `by` is the actor for the audit log (default actor.user).
   */
  stopAll(opts?: { reason?: string; by?: string }): { aborted: number; expiredApprovals: number };
  resumeAll(opts?: { by?: string }): void;
  descriptor(toolId: string): ToolDescriptor | undefined;
  grants(agentId?: string): Grant[];
  revokeGrant(id: string, by?: string): boolean;
  /** Forget the Rule-of-Two memory of a finished task or run. */
  endRun(scopeId: string): void;
  /** Deletes old rows (part of the security.sweep job). Returns how many rows went. */
  prune(cutoffs: GatePruneCutoffs): number;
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
  `ALTER TABLE security_gate_asks ADD COLUMN closed TEXT;
   UPDATE security_gate_asks SET closed = 'used' WHERE consumed_at IS NOT NULL;
   CREATE INDEX security_gate_asks_open ON security_gate_asks(closed, created_at);
   CREATE TABLE security_calls (
     run_id TEXT NOT NULL, id TEXT NOT NULL, task_id TEXT, agent_id TEXT NOT NULL, tool_id TEXT NOT NULL,
     at TEXT NOT NULL, ok INTEGER NOT NULL, gate TEXT NOT NULL, PRIMARY KEY (run_id, id));
   CREATE INDEX security_calls_task ON security_calls(task_id, id);
   CREATE INDEX security_calls_at ON security_calls(at);
   CREATE TABLE security_taint (scope_key TEXT PRIMARY KEY, caps TEXT NOT NULL, updated_at TEXT NOT NULL);
   CREATE TABLE security_gate_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);`,
];

const DEFAULT_TIMEOUT_MS = 120_000;
/** setTimeout fires at once for delays above 2^31-1 ms, which would time out every call. */
const MAX_TIMER_MS = 2_147_483_647;
const TAINT: Capability[] = ["reads-untrusted", "sensitive-data"];
/** A decision on one exact call is reused (approved once, or denied) only this long; after that the person is asked again. */
const DECISION_REUSE_MS = 24 * 60 * 60 * 1000;
const KILL_SWITCH_ERROR = "all agents are stopped (kill switch); the user has to resume";

type Gate = ToolResult["gate"];
type Outcome = { gate: Gate; ok: boolean; output?: unknown; error?: string; blockedBy?: ToolResult["blockedBy"] };

interface Registered {
  descriptor: ToolDescriptor;
  handler: ToolHandler;
  describeCall?: ToolCallDescriber;
  schema?: CompiledInputSchema;
}

interface CallState {
  reasons: string[];
  approvalId?: string;
  loginId?: string;
  costUsd: number;
}

interface GrantRow { id: string; agent_id: string; tool_id: string; effect: string; scope: string; scope_key: string; rule_of_two: number; approval_id: string | null; created_at: string }
interface AskRow { approval_id: string; fingerprint: string; agent_id: string; tool_id: string; scope_key: string; rule_of_two: number; closed: string | null }
interface CallRow { id: string; run_id: string; task_id: string | null; tool_id: string; at: string; ok: number; gate: string }

class GateAbort extends Error {
  readonly kind: "stopped" | "aborted" | "timeout";
  constructor(kind: "stopped" | "aborted" | "timeout") {
    super(kind === "timeout" ? "tool call timed out" : kind === "stopped" ? "stopped by the kill switch" : "aborted");
    this.kind = kind;
  }
}

const abortKind = (signal: AbortSignal): GateAbort => {
  const reason: unknown = signal.reason;
  return reason instanceof GateAbort ? reason : new GateAbort("aborted");
};

const denied = (error: string, blockedBy?: ToolResult["blockedBy"]): Outcome => ({ gate: "denied", ok: false, error, ...(blockedBy ? { blockedBy } : {}) });

interface LoginSlot { active: number; writers: number; queue: { limit: number; writer: boolean; grant: () => void }[] }

/**
 * The one gate every tool call passes. Order of checks (deny wins, cheapest first): kill switch → agent and
 * registration → access (base platform tools always) → never-list → remembered denials → policy "never" → input
 * schema → login → change proposal (ChangeLedger.authorize) → budget → Rule of Two → approval → login slot. It never
 * waits for a person: a call that needs approval returns gate "pending-approval" with approvalId, and the caller
 * submits it again with ToolCall.approvalId once the approval is granted (callWithApproval). Every call, allowed or
 * not, gets a run.tool.call/run.tool.result event and an audit entry.
 */
export function createToolGate(deps: ToolGateDeps): SecurityToolGate {
  const { db, events, audit, approvals } = deps;
  const now = deps.now ?? systemClock;
  const nowIso = (): string => now().toISOString();
  db.migrate("security.gate", MIGRATIONS);
  const tools = new Map<string, Registered>();
  const running = new Set<AbortController>();
  const slots = new Map<string, LoginSlot>();
  let currentStop = new AbortController();

  const policy = (): GlobalPolicy => (typeof deps.policy === "function" ? deps.policy() : deps.policy) ?? {};
  const personLocale = (): Locale => deps.locale?.() ?? "nl";
  const timeoutFor = (d: ToolDescriptor): number => {
    const v = d.timeoutMs ?? deps.timeoutMs;
    if (v === undefined || Number.isNaN(v) || v <= 0) return DEFAULT_TIMEOUT_MS;
    return Math.min(v, MAX_TIMER_MS);
  };
  const safely = (what: string, fn: () => void): void => {
    try {
      fn();
    } catch (err) {
      console.error(`[security] ${what} failed`, err);
    }
  };

  // ── kill switch state (survives restarts) ──────────────────────────────────────────────
  const halted = (): boolean => db.get<{ value: string }>("SELECT value FROM security_gate_state WHERE key = 'halted'")?.value === "1";
  const setHalted = (on: boolean): void => {
    db.run(
      "INSERT INTO security_gate_state (key, value, updated_at) VALUES ('halted', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      [on ? "1" : "0", nowIso()],
    );
  };

  // ── grants ─────────────────────────────────────────────────────────────────────────────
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
      [newId("grt"), g.agentId, g.toolId, g.effect, g.scope, g.scopeKey, g.ruleOfTwo ? 1 : 0, g.approvalId ?? null, nowIso()],
    );
  };

  const closeAsk = (approvalId: string, why: "used" | "stale" | "stopped"): boolean =>
    db.run("UPDATE security_gate_asks SET closed = ?, consumed_at = ? WHERE approval_id = ? AND closed IS NULL", [why, nowIso(), approvalId]).changes > 0;

  /**
   * Turns a gate approval decided with scope task or always-for-agent into grants, exactly once: the ask is closed
   * in the same step, so a grant the person revokes later is never brought back by the old approval.
   * Returns false when there was nothing (left) to remember.
   */
  const rememberDecision = (a: Approval): boolean => {
    if ((a.status !== "approved" && a.status !== "denied") || (a.scope ?? "once") === "once") return false;
    return db.tx(() => {
      const ask = db.get<AskRow>("SELECT * FROM security_gate_asks WHERE approval_id = ?", [a.id]);
      if (!ask || ask.closed !== null) return false;
      const effect = a.status === "approved" ? "allow" : "deny";
      const base = { agentId: ask.agent_id, toolId: ask.tool_id, effect, approvalId: a.id } as const;
      if (a.scope === "always-for-agent") storeGrant({ ...base, scope: "always-for-agent", scopeKey: "*", ruleOfTwo: false });
      if (a.scope === "task" || (a.scope === "always-for-agent" && ask.rule_of_two === 1)) {
        storeGrant({ ...base, scope: "task", scopeKey: ask.scope_key, ruleOfTwo: ask.rule_of_two === 1 });
      }
      return closeAsk(a.id, "used");
    });
  };

  events.subscribe(
    (e) => {
      if (e.type !== "approval.resolved") return;
      safely("remembering a decision", () => {
        const a = approvals.get(e.data.id);
        if (a) rememberDecision(a);
      });
    },
    (e) => e.type === "approval.resolved" && (e.data as Approval).payload?.source === "tool-gate",
  );

  const alwaysDeniedTools = (agentId: string): Set<string> =>
    new Set(db.all<{ tool_id: string }>("SELECT tool_id FROM security_grants WHERE agent_id = ? AND scope = 'always-for-agent' AND effect = 'deny'", [agentId]).map((r) => r.tool_id));

  // ── visibility ─────────────────────────────────────────────────────────────────────────
  const currentAgent = (agent: AgentDefinition): AgentDefinition => deps.agents?.get(agent.id) ?? agent;

  const visibleTools = (given: AgentDefinition): ToolDescriptor[] => {
    const agent = currentAgent(given);
    if (agent.enabled === false) return [];
    const p = policy();
    const deniedAlways = alwaysDeniedTools(agent.id);
    let cached: Login[] | undefined;
    const logins = (): Login[] => (cached ??= deps.vault?.logins() ?? []);
    return [...tools.values()]
      .map((r) => r.descriptor)
      .filter((d) =>
        toolInAccess(agent, d) &&
        !globallyDenied(p, d) &&
        decide(agent, d, p).decision !== "never" &&
        !deniedAlways.has(d.id) &&
        (!d.requiresLogin || usableLogins(logins(), d.requiresLogin, agent).length > 0));
  };

  // ── recorded calls (ToolContext.lookupCall) ────────────────────────────────────────────
  const recorded = (runId: string, id: string): CallRow | undefined =>
    db.get<CallRow>("SELECT * FROM security_calls WHERE run_id = ? AND id = ?", [runId, id]);

  const record = (call: ToolCall, taskId: string | undefined, result: ToolResult): void => {
    db.run(
      `INSERT INTO security_calls (run_id, id, task_id, agent_id, tool_id, at, ok, gate) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id, id) DO UPDATE SET task_id = excluded.task_id, agent_id = excluded.agent_id, tool_id = excluded.tool_id, at = excluded.at, ok = excluded.ok, gate = excluded.gate`,
      [call.runId, result.callId, taskId ?? null, call.agentId, call.toolId, nowIso(), result.ok ? 1 : 0, result.gate],
    );
  };

  const lookupCall = (callId: string, runId: string, taskId: string | undefined): RecordedCall | undefined => {
    const row = db.get<CallRow>(
      "SELECT * FROM security_calls WHERE id = ? AND (run_id = ? OR (? IS NOT NULL AND task_id = ?)) ORDER BY at DESC LIMIT 1",
      [callId, runId, taskId ?? null, taskId ?? null],
    );
    return row ? { id: row.id, toolId: row.tool_id, runId: row.run_id, ...(row.task_id ? { taskId: row.task_id } : {}), at: row.at, ok: row.ok === 1 } : undefined;
  };

  // ── Rule of Two memory (survives restarts) ─────────────────────────────────────────────
  const taintOf = (scopeKey: string): Set<Capability> => {
    const row = db.get<{ caps: string }>("SELECT caps FROM security_taint WHERE scope_key = ?", [scopeKey]);
    return new Set(row ? (JSON.parse(row.caps) as Capability[]) : []);
  };
  const addTaint = (scopeKey: string, caps: readonly Capability[]): void => {
    const add = caps.filter((c) => TAINT.includes(c));
    if (add.length === 0) return;
    const set = taintOf(scopeKey);
    for (const c of add) set.add(c);
    db.run(
      "INSERT INTO security_taint (scope_key, caps, updated_at) VALUES (?, ?, ?) ON CONFLICT(scope_key) DO UPDATE SET caps = excluded.caps, updated_at = excluded.updated_at",
      [scopeKey, JSON.stringify([...set].sort()), nowIso()],
    );
  };

  /** Data behind a login is treated as sensitive for the Rule of Two. */
  const effectiveCaps = (d: ToolDescriptor): Capability[] =>
    d.requiresLogin && !d.capabilities.includes("sensitive-data") ? [...d.capabilities, "sensitive-data"] : d.capabilities;

  // ── change proposals ───────────────────────────────────────────────────────────────────
  const checkChange = (proposalId: string | undefined, agent: AgentDefinition, taskId: string | undefined): { outcome: Outcome } | { record: ChangeRecord } => {
    const fail = (gate: Gate, error: string): { outcome: Outcome } => ({ outcome: { gate, ok: false, error } });
    if (!deps.changes) return fail("missing-evidence", "this tool changes the outside world and needs a change proposal, but no change ledger is connected");
    if (!proposalId) return fail("missing-evidence", "this tool changes the outside world: propose the change first (reason, evidence, expected effect, metric) and pass changeProposalId");
    let auth: ReturnType<ChangeLedger["authorize"]>;
    try {
      auth = deps.changes.authorize(proposalId, { agentId: agent.id, ...(taskId ? { taskId } : {}) });
    } catch (err) {
      return fail("missing-evidence", `change proposal ${proposalId} cannot be checked: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (auth.ok) return { record: auth.record };
    let rec: ChangeRecord | undefined;
    try {
      rec = deps.changes.get(proposalId);
    } catch {
      rec = undefined;
    }
    const cooling = rec?.rejectionCode === "cooldown" ||
      (rec?.status === "rejected" && rec.cooldownUntil !== undefined && rec.cooldownUntil > nowIso()) ||
      /cooldown/i.test(auth.reason);
    return fail(cooling ? "cooldown" : "missing-evidence", `change proposal ${proposalId} does not allow this call: ${auth.reason}`);
  };

  // ── approvals ──────────────────────────────────────────────────────────────────────────
  const stale = (a: Approval): boolean => a.decidedAt !== undefined && now().getTime() - Date.parse(a.decidedAt) > DECISION_REUSE_MS;

  const pending = (): Outcome => ({ gate: "pending-approval", ok: false, error: "waiting for the person's approval" });

  /**
   * Runs the call on an approved approval. A "once" approval runs exactly one call; a task or always-for-agent
   * approval runs through the grants it leaves, so it only counts here while it has not been turned into grants yet
   * (a grant the person revoked since then stays revoked).
   */
  const useApproved = (a: Approval, state: CallState): Outcome | undefined => {
    const scope = a.scope ?? "once";
    if (scope === "once" ? !closeAsk(a.id, "used") : !rememberDecision(a)) return denied("this approval was already used; call again to ask the person");
    state.reasons.push(`approved:${scope}`);
    return undefined;
  };

  interface ApprovalInput {
    call: ToolCall;
    agent: AgentDefinition;
    d: ToolDescriptor;
    input: Record<string, unknown>;
    proposalId: string | undefined;
    scopeKey: string;
    ruleOfTwo: boolean;
    record: ChangeRecord | undefined;
    signal: AbortSignal;
  }

  /** undefined = go ahead; otherwise the outcome to return (pending-approval or a denial). */
  const resolveApproval = (q: ApprovalInput, state: CallState): Outcome | undefined => {
    const { call, agent, d, ruleOfTwo, scopeKey } = q;
    const grants = findGrants(agent.id, d.id, scopeKey).filter((g) => g.effect === "allow");
    const granted = ruleOfTwo
      ? grants.find((g) => g.scope === "task" && g.ruleOfTwo)
      : grants.find((g) => g.scope === "always-for-agent" || g.scope === "task");
    const fingerprint = sha256(canonicalJson({ agentId: agent.id, toolId: d.id, input: q.input, changeProposalId: q.proposalId }));
    if (granted) {
      state.reasons.push(`grant:${granted.scope}`);
      if (granted.approvalId) state.approvalId = granted.approvalId;
      if (call.approvalId) db.run("UPDATE security_gate_asks SET closed = 'used', consumed_at = ? WHERE approval_id = ? AND fingerprint = ? AND closed IS NULL", [nowIso(), call.approvalId, fingerprint]);
      return undefined;
    }

    if (call.approvalId) {
      state.approvalId = call.approvalId;
      const ask = db.get<AskRow>("SELECT * FROM security_gate_asks WHERE approval_id = ?", [call.approvalId]);
      if (!ask || ask.agent_id !== agent.id || ask.tool_id !== d.id || ask.fingerprint !== fingerprint) {
        return denied(`approval ${call.approvalId} does not belong to this agent, tool and input`);
      }
      if (ruleOfTwo && ask.rule_of_two !== 1) {
        return denied("this call now combines untrusted input, sensitive data and an external effect (Rule of Two); the approval did not cover that, call again to ask the person");
      }
      if (ask.closed === "stopped") return denied("the kill switch withdrew this approval request; call again to ask the person");
      const a = approvals.get(call.approvalId);
      if (!a) return denied(`approval ${call.approvalId} not found`);
      if (a.status === "pending") return pending();
      if (a.status === "expired") return denied("the approval request expired without an answer");
      if (a.status === "denied") {
        rememberDecision(a);
        return denied("the person denied this call", "person");
      }
      if (stale(a)) return denied("this approval is too old to use; call again to ask the person");
      return useApproved(a, state);
    }

    const open = db.all<AskRow>(
      "SELECT * FROM security_gate_asks WHERE fingerprint = ? AND closed IS NULL AND rule_of_two >= ? ORDER BY created_at DESC",
      [fingerprint, ruleOfTwo ? 1 : 0],
    );
    for (const ask of open) {
      const a = approvals.get(ask.approval_id);
      if (!a || a.status === "expired" || stale(a)) {
        closeAsk(ask.approval_id, "stale");
        continue;
      }
      state.approvalId = a.id;
      if (a.status === "denied") {
        rememberDecision(a);
        return denied("the person denied this exact call; change the approach or ask them", "person");
      }
      if (a.status === "pending") return pending();
      return useApproved(a, state);
    }

    if (q.signal.aborted) throw abortKind(q.signal);
    const lang = personLocale();
    const describer = tools.get(d.id)?.describeCall;
    const whyKeys = [
      ...(state.reasons.some((r) => r.startsWith("autonomy-1")) ? ["why.autonomy"] : []),
      ...(state.reasons.some((r) => r.includes("policy")) ? ["why.policy"] : []),
      ...(ruleOfTwo ? ["why.ruleOfTwo"] : []),
    ];
    const critic = q.record?.necessity ? { necessity: q.record.necessity, ...(q.record.necessityReason ? { reason: q.record.necessityReason } : {}) } : undefined;
    // The critic's doubt comes first, so a shortened card still shows it; its agreement comes last.
    const criticLine = critic ? t(lang, `why.critic.${critic.necessity}`, { reason: critic.reason ?? "" }).trim() : undefined;
    const doubts = critic !== undefined && critic.necessity !== "needed";
    const why = [
      ...(doubts && criticLine ? [criticLine] : []),
      ...whyKeys.map((k) => t(lang, k)),
      ...(q.record ? [t(lang, "why.change", { problem: q.record.problem, effect: q.record.expectedEffect })] : []),
      ...(!doubts && criticLine ? [criticLine] : []),
    ].join(" ");
    const a = approvals.request({
      agentId: agent.id,
      runId: call.runId,
      ...(call.taskId ? { taskId: call.taskId } : {}),
      kind: "tool-call",
      title: t(lang, "approval.title", {
        agent: agent.name,
        action: callPhrase({ descriptor: d, input: q.input, locale: lang, ...(q.record ? { record: q.record } : {}), ...(describer ? { describeCall: describer } : {}) }),
      }),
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
        input: q.input,
        inputSha256: sha256(canonicalJson(q.input)),
        actions: actionsOf(d),
        capabilities: effectiveCaps(d),
        reasons: state.reasons,
        ruleOfTwo,
        ...(q.proposalId ? { changeProposalId: q.proposalId } : {}),
        fingerprint,
      },
      ...(critic ? { critic } : {}),
    });
    db.run(
      "INSERT INTO security_gate_asks (approval_id, fingerprint, agent_id, tool_id, scope_key, rule_of_two, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [a.id, fingerprint, agent.id, d.id, scopeKey, ruleOfTwo ? 1 : 0, nowIso()],
    );
    state.approvalId = a.id;
    return pending();
  };

  // ── login slots: Login.concurrency and one writer per login ────────────────────────────
  const limitOf = (l: Login): number => (l.concurrency === "parallel" ? Number.POSITIVE_INFINITY : l.concurrency === "exclusive" ? 1 : l.concurrency.max);
  const slotOf = (id: string): LoginSlot => {
    let s = slots.get(id);
    if (!s) slots.set(id, (s = { active: 0, writers: 0, queue: [] }));
    return s;
  };
  const fits = (s: LoginSlot, limit: number, writer: boolean): boolean => s.active < limit && (!writer || s.writers === 0);

  const take = (loginId: string, s: LoginSlot, writer: boolean): (() => void) => {
    s.active++;
    if (writer) s.writers++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      s.active--;
      if (writer) s.writers--;
      drain(loginId, s);
    };
  };

  /** First come, first served: a waiting writer is not overtaken by later readers. */
  const drain = (loginId: string, s: LoginSlot): void => {
    while (s.queue.length > 0 && fits(s, s.queue[0]!.limit, s.queue[0]!.writer)) s.queue.shift()!.grant();
    if (s.active === 0 && s.queue.length === 0) slots.delete(loginId);
  };

  const acquireLogin = (
    candidates: readonly Login[],
    writer: boolean,
    signal: AbortSignal,
    waitMs: number,
  ): Promise<{ login: Login; release: () => void } | { busy: Login }> => {
    for (const l of candidates) {
      const s = slotOf(l.id);
      if (s.queue.length === 0 && fits(s, limitOf(l), writer)) return Promise.resolve({ login: l, release: take(l.id, s, writer) });
      if (s.active === 0 && s.queue.length === 0) slots.delete(l.id);
    }
    const login = candidates[0]!;
    const s = slotOf(login.id);
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(abortKind(signal));
      const leave = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        const i = s.queue.indexOf(entry);
        if (i >= 0) s.queue.splice(i, 1);
      };
      const entry = {
        limit: limitOf(login),
        writer,
        grant: () => {
          leave();
          resolve({ login, release: take(login.id, s, writer) });
        },
      };
      const onAbort = (): void => {
        leave();
        drain(login.id, s);
        reject(abortKind(signal));
      };
      const timer = setTimeout(() => {
        leave();
        drain(login.id, s);
        resolve({ busy: login });
      }, waitMs);
      signal.addEventListener("abort", onAbort, { once: true });
      s.queue.push(entry);
    });
  };

  // ── execution ──────────────────────────────────────────────────────────────────────────
  const execute = async (reg: Registered, input: Record<string, unknown>, handlerCtx: ToolContext, signal: AbortSignal): Promise<unknown> => {
    const work = Promise.resolve().then(() => reg.handler(input, handlerCtx));
    work.catch(() => undefined);
    return new Promise<unknown>((resolve, reject) => {
      if (signal.aborted) return reject(abortKind(signal));
      const onAbort = (): void => reject(abortKind(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      work.then(
        (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
        (e: unknown) => { signal.removeEventListener("abort", onAbort); reject(e); },
      );
    });
  };

  const inputSchemaOf = (reg: Registered): CompiledInputSchema => (reg.schema ??= compileInputSchema(reg.descriptor.inputSchema));

  const evaluate = async (call: ToolCall, ctx: ToolCallContext, state: CallState, ctl: AbortController): Promise<Outcome> => {
    if (halted()) return denied(KILL_SWITCH_ERROR);
    if (call.agentId !== ctx.agent.id || call.runId !== ctx.runId) return denied("tool call does not belong to this agent run");
    if (call.taskId && ctx.taskId && call.taskId !== ctx.taskId) return denied("tool call does not belong to this task");
    const taskId = call.taskId ?? ctx.taskId;
    const agent = deps.agents ? deps.agents.get(ctx.agent.id) : ctx.agent;
    if (!agent) return denied(`unknown agent ${ctx.agent.id}`);
    if (agent.enabled === false) return denied("agent is disabled");
    const reg = tools.get(call.toolId);
    if (!reg) return denied(`unknown tool ${call.toolId}`);
    const d = reg.descriptor;
    if (!toolInAccess(agent, d)) return denied(`agent has no access to ${d.id}`, "policy");
    if (ctx.chat && !taskId && !allowedInChat(d)) return denied(CHAT_SCOPE_ERROR);
    const p = policy();
    if (globallyDenied(p, d)) return denied(`${d.id} is on the never list`, "policy");
    const scopeKey = taskId ?? call.runId;
    if (findGrants(agent.id, d.id, scopeKey).some((g) => g.effect === "deny")) {
      state.reasons.push("remembered-deny");
      return denied("the person denied this tool for this agent", "person");
    }
    const verdict = decide(agent, d, p);
    state.reasons.push(...verdict.reasons);
    if (verdict.decision === "never") return denied(`policy forbids this action (${actionsOf(d).join(", ")})`, "policy");

    const fromInput = d.requiresChangeProposal ? call.input[CHANGE_PROPOSAL_FIELD] : undefined;
    const proposalId = call.changeProposalId ?? (typeof fromInput === "string" ? fromInput : undefined);
    const input = d.requiresChangeProposal && CHANGE_PROPOSAL_FIELD in call.input
      ? Object.fromEntries(Object.entries(call.input).filter(([k]) => k !== CHANGE_PROPOSAL_FIELD))
      : call.input;

    const schema = inputSchemaOf(reg);
    if (schema.check) {
      const res = schema.check(input);
      if (!res.ok) return denied(`invalid input for ${d.id}: ${res.error}`);
    } else if (schema.unsupported) {
      state.reasons.push("input-schema-unchecked");
    }

    let candidates: Login[] = [];
    if (d.requiresLogin) {
      candidates = deps.vault ? usableLogins(deps.vault.logins(), d.requiresLogin, agent) : [];
      if (candidates.length === 0) return denied(`no usable login for ${d.requiresLogin}; the person has to (re)connect it`, "login");
    }

    let changeRecord: ChangeRecord | undefined;
    if (d.requiresChangeProposal) {
      const res = checkChange(proposalId, agent, taskId);
      if ("outcome" in res) return res.outcome;
      changeRecord = res.record;
    }

    if (deps.budget && !deps.budget.allow(agent.id, d.costEstimateUsd)) return { gate: "over-budget", ok: false, error: "budget limit reached; work pauses until the budget allows it" };

    const caps = effectiveCaps(d);
    const ruleOfTwo = ruleOfTwoViolated(caps, taintOf(scopeKey));
    if (ruleOfTwo) state.reasons.push("rule-of-two");
    if (verdict.decision === "ask" || ruleOfTwo) {
      const blocked = resolveApproval({ call, agent, d, input, proposalId, scopeKey, ruleOfTwo, record: changeRecord, signal: ctl.signal }, state);
      if (blocked) return blocked;
    }

    let release: (() => void) | undefined;
    let login: Login | undefined;
    if (candidates.length > 0) {
      const slot = await acquireLogin(candidates, writesThroughLogin(d), ctl.signal, timeoutFor(d));
      if ("busy" in slot) return denied(`login ${slot.busy.label} is busy (its concurrency limit is reached); try again later`);
      ({ login, release } = slot);
      state.loginId = login.id;
    }

    let credentials: Record<string, string> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (login) {
        credentials = await deps.vault!.getSecret(login.id);
        if (!credentials) return denied(`login ${login.label} has no stored secret; the person has to connect it`, "login");
      }
      const secrets = Object.values(credentials ?? {});
      const handlerCtx: ToolContext = {
        agent,
        runId: call.runId,
        ...(taskId ? { taskId } : {}),
        signal: ctl.signal,
        ...(credentials ? { credentials: Object.freeze({ ...credentials }) } : {}),
        ...(state.approvalId ? { approvalId: state.approvalId } : {}),
        reportCost(usd: number) {
          if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0) return;
          state.costUsd += usd;
          safely("budget record", () => deps.budget?.record(agent.id, { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: usd }, call.runId));
        },
        lookupCall: (callId: string) => lookupCall(callId, call.runId, taskId),
      };
      timer = setTimeout(() => ctl.abort(new GateAbort("timeout")), timeoutFor(d));
      addTaint(scopeKey, caps);
      try {
        const output = await execute(reg, input, handlerCtx, ctl.signal);
        if (changeRecord?.status === "proposed") {
          try {
            deps.changes!.markApplied(changeRecord.id);
          } catch (err) {
            state.reasons.push(`mark-applied-failed:${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return { gate: "allowed", ok: true, output: redactValues(output, secrets) };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const gate: Gate = err instanceof GateAbort && err.kind !== "timeout" ? "denied" : "allowed";
        const detail = err instanceof ToolFailure && err.output !== undefined ? { output: redactValues(err.output, secrets) } : {};
        return { gate, ok: false, error: redactValues(message, secrets), ...detail };
      }
    } finally {
      clearTimeout(timer);
      release?.();
    }
  };

  const publish = (fn: () => void): void => safely("event publish", fn);
  const auditSafely = (by: string, action: string, subject: string | undefined, data: Record<string, unknown>): void =>
    safely("audit append", () => audit.append(by, action, subject, data));

  return {
    register(tool, handler, opts) {
      let descriptor = ToolDescriptor.parse(tool);
      const platform = platformTool(descriptor);
      if (platform && descriptor.action !== platform.action) descriptor = { ...descriptor, action: platform.action };
      tools.set(descriptor.id, { descriptor, handler, ...(opts?.describeCall ? { describeCall: opts.describeCall } : {}) });
    },

    unregister(toolId) {
      tools.delete(toolId);
    },

    toolsFor(agent) {
      return visibleTools(agent);
    },

    search(agent, query, limit = 10) {
      const deferred = visibleTools(agent).filter((d) => d.deferred);
      const words = query.toLowerCase().split(/[^\p{L}\p{N}_:-]+/u).filter((w) => w.length > 1);
      if (words.length === 0) return deferred.sort((a, b) => a.id.localeCompare(b.id)).slice(0, limit);
      return deferred
        .map((d) => {
          const key = `${d.id} ${d.name}`.toLowerCase();
          const text = d.description.toLowerCase();
          return { d, score: words.reduce((s, w) => s + (key.includes(w) ? 2 : 0) + (text.includes(w) ? 1 : 0), 0) };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.d.id.localeCompare(b.d.id))
        .slice(0, Math.max(0, limit))
        .map((x) => x.d);
    },

    async call(rawCall, ctx) {
      const started = performance.now();
      const parsed = ToolCall.safeParse(rawCall);
      const callId = typeof rawCall?.id === "string" && rawCall.id.length >= 3 ? rawCall.id : newId("tcl");
      const state: CallState = { reasons: [], costUsd: 0 };
      const ctl = new AbortController();
      const unlink: (() => void)[] = [];
      const link = (s: AbortSignal | undefined, reason: () => unknown): void => {
        if (!s) return;
        if (s.aborted) return ctl.abort(reason());
        const fn = (): void => ctl.abort(reason());
        s.addEventListener("abort", fn, { once: true });
        unlink.push(() => s.removeEventListener("abort", fn));
      };
      link(currentStop.signal, () => new GateAbort("stopped"));
      link(ctx.signal, () => new GateAbort("aborted"));

      let outcome: Outcome;
      if (!parsed.success) {
        outcome = denied("invalid tool call");
      } else {
        const call = parsed.data;
        const resubmit = recorded(call.runId, callId)?.gate === "pending-approval";
        if (!resubmit) publish(() => events.publish({ type: "run.tool.call", agentId: call.agentId, runId: call.runId, ...(call.taskId ? { taskId: call.taskId } : {}), data: call }));
        running.add(ctl);
        try {
          outcome = await evaluate(call, ctx, state, ctl);
        } catch (err) {
          outcome = err instanceof GateAbort
            ? { gate: err.kind === "timeout" ? "allowed" : "denied", ok: false, error: err.message }
            : denied(`gate error: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          running.delete(ctl);
        }
      }
      for (const off of unlink) off();

      const result: ToolResult = {
        callId,
        ok: outcome.ok,
        ...(outcome.output !== undefined ? { output: outcome.output } : {}),
        ...(outcome.error !== undefined ? { error: outcome.error } : {}),
        gate: outcome.gate,
        ...(outcome.blockedBy ? { blockedBy: outcome.blockedBy } : {}),
        ...(state.approvalId ? { approvalId: state.approvalId } : {}),
        durationMs: Math.max(0, Math.round(performance.now() - started)),
        costUsd: state.costUsd,
      };
      const agentId = parsed.success ? parsed.data.agentId : ctx.agent.id;
      const runId = parsed.success ? parsed.data.runId : ctx.runId;
      const taskId = parsed.success ? (parsed.data.taskId ?? ctx.taskId) : ctx.taskId;
      if (parsed.success) safely("call record", () => record(parsed.data, taskId, result));
      publish(() => events.publish({ type: "run.tool.result", agentId, runId, ...(taskId ? { taskId } : {}), data: result }));
      auditSafely(actor.agent(agentId), "tool.call", parsed.success ? parsed.data.toolId : String(rawCall?.toolId ?? "?"), {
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
      return result;
    },

    stopAll(opts = {}) {
      setHalted(true);
      const aborted = running.size;
      const stop = currentStop;
      currentStop = new AbortController();
      stop.abort(new GateAbort("stopped"));
      let expiredApprovals = 0;
      for (const ask of db.all<{ approval_id: string }>("SELECT approval_id FROM security_gate_asks WHERE closed IS NULL")) {
        safely("withdrawing an approval", () => {
          const a = approvals.get(ask.approval_id);
          if (a?.status === "pending" && approvals.expire(a.id)?.status === "expired") expiredApprovals++;
        });
        closeAsk(ask.approval_id, "stopped");
      }
      auditSafely(opts.by ?? actor.user, "gate.stop-all", undefined, { aborted, expiredApprovals, reason: opts.reason });
      publish(() => events.publish({ type: "system", data: { level: "warn", message: `kill switch: ${aborted} running tool call(s) stopped, ${expiredApprovals} approval request(s) withdrawn, new calls held` } }));
      return { aborted, expiredApprovals };
    },

    resumeAll(opts = {}) {
      if (!halted()) return;
      setHalted(false);
      auditSafely(opts.by ?? actor.user, "gate.resume-all", undefined, {});
      publish(() => events.publish({ type: "system", data: { level: "info", message: "kill switch released: tool calls allowed again" } }));
    },

    halted,

    descriptor(toolId) {
      return tools.get(toolId)?.descriptor;
    },

    grants(agentId) {
      const rows = agentId
        ? db.all<GrantRow>("SELECT * FROM security_grants WHERE agent_id = ? ORDER BY created_at", [agentId])
        : db.all<GrantRow>("SELECT * FROM security_grants ORDER BY created_at");
      return rows.map(toGrant);
    },

    revokeGrant(id, by = actor.user) {
      const removed = db.run("DELETE FROM security_grants WHERE id = ?", [id]).changes > 0;
      if (removed) auditSafely(by, "grant.revoked", id, {});
      return removed;
    },

    endRun(scopeId) {
      db.run("DELETE FROM security_taint WHERE scope_key = ?", [scopeId]);
    },

    prune(cutoffs) {
      let n = 0;
      if (cutoffs.asks) {
        n += db.run("DELETE FROM security_gate_asks WHERE created_at < ? AND closed IS NOT NULL", [cutoffs.asks]).changes;
        for (const { approval_id } of db.all<{ approval_id: string }>("SELECT approval_id FROM security_gate_asks WHERE created_at < ? AND closed IS NULL", [cutoffs.asks])) {
          if (approvals.get(approval_id)?.status === "pending") continue;
          n += db.run("DELETE FROM security_gate_asks WHERE approval_id = ?", [approval_id]).changes;
        }
      }
      if (cutoffs.taskGrants) n += db.run("DELETE FROM security_grants WHERE scope = 'task' AND created_at < ?", [cutoffs.taskGrants]).changes;
      if (cutoffs.calls) n += db.run("DELETE FROM security_calls WHERE at < ?", [cutoffs.calls]).changes;
      if (cutoffs.taint) n += db.run("DELETE FROM security_taint WHERE updated_at < ?", [cutoffs.taint]).changes;
      return n;
    },
  };
}
