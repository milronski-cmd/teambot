import type { ActionKind, AgentDefinition, Capability, Login, PolicyDecision, ToolDescriptor } from "@teambot/contracts";

/** Installation-wide policy, merged with each agent's own policy. The strictest decision wins. */
export interface GlobalPolicy {
  actions?: Partial<Record<ActionKind, PolicyDecision>>;
  /** Tool patterns nobody may call (same syntax as AgentAccess.tools): the user's "never" list. */
  denyTools?: string[];
  /**
   * Autonomy as a floor (default on): level 0 (advise only) may only read; level 1 (prepare, user executes)
   * needs approval for anything but reading. Levels 2 and 3 follow the policy.
   */
  autonomyFloor?: boolean;
}

const RANK: Record<PolicyDecision, number> = { always: 0, ask: 1, never: 2 };

export const strictest = (...ds: (PolicyDecision | undefined)[]): PolicyDecision =>
  ds.reduce<PolicyDecision>((acc, d) => (d !== undefined && RANK[d] > RANK[acc] ? d : acc), "always");

/** Action kinds a capability label implies, so a mislabelled tool cannot slip past e.g. the spend-money policy. */
const CAPABILITY_ACTIONS: Partial<Record<Capability, ActionKind>> = {
  "costs-money": "spend-money",
  "messages-people": "message-people",
  "system-change": "system-change",
  "external-change": "write",
};

export function actionsOf(tool: Pick<ToolDescriptor, "action" | "capabilities">): ActionKind[] {
  const set = new Set<ActionKind>([tool.action]);
  for (const c of tool.capabilities) {
    const a = CAPABILITY_ACTIONS[c];
    if (a) set.add(a);
  }
  return [...set];
}

const DEFAULT_AGENT_DECISION = (a: ActionKind): PolicyDecision => (a === "read" ? "always" : "ask");

export interface PolicyVerdict {
  decision: PolicyDecision;
  /** Why it is not "always": which layer set the decision (for the approval card and the audit log). */
  reasons: string[];
}

export function decide(agent: AgentDefinition, tool: Pick<ToolDescriptor, "action" | "capabilities">, global: GlobalPolicy = {}): PolicyVerdict {
  let decision: PolicyDecision = "always";
  const reasons: string[] = [];
  const raise = (d: PolicyDecision | undefined, reason: string): void => {
    if (d === undefined || RANK[d] === 0) return;
    if (RANK[d] > RANK[decision]) decision = d;
    reasons.push(`${reason}:${d}`);
  };
  for (const action of actionsOf(tool)) {
    raise(agent.access?.policy?.[action] ?? DEFAULT_AGENT_DECISION(action), `agent-policy:${action}`);
    raise(global.actions?.[action], `global-policy:${action}`);
    if (global.autonomyFloor !== false && action !== "read") {
      if (agent.autonomy === 0) raise("never", `autonomy-0:${action}`);
      else if (agent.autonomy === 1) raise("ask", `autonomy-1:${action}`);
    }
  }
  return { decision, reasons };
}

/** One AgentAccess.tools entry: "*", an exact tool id, "mcp:<server>" (every tool of that server) or a "prefix*". */
export function patternMatches(pattern: string, tool: Pick<ToolDescriptor, "id" | "source">): boolean {
  if (pattern === "*" || pattern === tool.id) return true;
  if (/^mcp:[^:]+$/.test(pattern) && (tool.source === pattern || tool.id.startsWith(`${pattern}:`))) return true;
  if (pattern.length > 1 && pattern.endsWith("*")) return tool.id.startsWith(pattern.slice(0, -1));
  return false;
}

/** Entries starting with "!" exclude and always win over inclusions. */
export function accessAllows(patterns: readonly string[], tool: Pick<ToolDescriptor, "id" | "source">): boolean {
  let allowed = false;
  for (const p of patterns) {
    if (p.startsWith("!")) {
      if (patternMatches(p.slice(1), tool)) return false;
    } else if (!allowed && patternMatches(p, tool)) {
      allowed = true;
    }
  }
  return allowed;
}

export const globallyDenied = (global: GlobalPolicy, tool: Pick<ToolDescriptor, "id" | "source">): boolean =>
  (global.denyTools ?? []).some((p) => patternMatches(p.startsWith("!") ? p.slice(1) : p, tool));

/**
 * A login is usable when the login lists the agent or the agent's access lists the login (either side may grant).
 * Logins for a tool match on id or on service (ToolDescriptor.requiresLogin names a service such as
 * "google-search-console").
 */
export function loginUsableBy(login: Login, agent: AgentDefinition): boolean {
  return login.allowedAgentIds.includes(agent.id) || (agent.access?.logins ?? []).includes(login.id);
}

export function pickLogin(logins: readonly Login[], requires: string, agent: AgentDefinition): Login | undefined {
  const candidates = logins.filter((l) => (l.service === requires || l.id === requires) && loginUsableBy(l, agent));
  return candidates.find((l) => l.status === "ok");
}

/** Capabilities that carry an external effect for the Rule of Two. */
const EFFECTS: Capability[] = ["external-change", "messages-people", "costs-money", "system-change"];

/**
 * Rule of Two: within one run, untrusted input + sensitive data + an external effect may not come together without
 * a person's approval. `taint` holds what earlier calls in the same run already brought in.
 */
export function ruleOfTwoViolated(capabilities: readonly Capability[], taint: ReadonlySet<Capability>): boolean {
  const has = (c: Capability): boolean => capabilities.includes(c) || taint.has(c);
  return has("reads-untrusted") && has("sensitive-data") && capabilities.some((c) => EFFECTS.includes(c));
}
