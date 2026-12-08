import type { AgentDefinition, Login } from "@teambot/contracts";

/**
 * Logins whose browser session may go into this agent's browser. Security invariant: both the
 * vault entry (allowedAgentIds, set by the user on the login) and the agent's own access list
 * must allow it, so an agent definition alone can never widen access to a login.
 */
export function permittedLogins(all: Login[], agentId: string, agent?: Pick<AgentDefinition, "access">): Login[] {
  return all.filter((l) =>
    l.kind === "browser-session" &&
    l.allowedAgentIds.includes(agentId) &&
    (agent === undefined || agent.access.logins.includes(l.id)));
}

function limitOf(l: Login): number {
  if (l.concurrency === "parallel") return Number.POSITIVE_INFINITY;
  if (l.concurrency === "exclusive") return 1;
  return l.concurrency.max;
}

/** Per-login borrowing for sites that do not allow parallel sessions ("exclusive" or max N). */
export class LoginLeases {
  private held = new Map<string, Set<string>>();

  tryLease(login: Login, agentId: string): boolean {
    const set = this.held.get(login.id) ?? new Set<string>();
    if (set.has(agentId)) return true;
    if (set.size >= limitOf(login)) return false;
    set.add(agentId);
    this.held.set(login.id, set);
    return true;
  }

  holders(loginId: string): string[] {
    return [...(this.held.get(loginId) ?? [])];
  }

  release(loginId: string, agentId: string): void {
    const set = this.held.get(loginId);
    if (!set) return;
    set.delete(agentId);
    if (set.size === 0) this.held.delete(loginId);
  }

  releaseAll(agentId: string): string[] {
    const released: string[] = [];
    for (const [loginId, set] of this.held) {
      if (set.delete(agentId)) released.push(loginId);
      if (set.size === 0) this.held.delete(loginId);
    }
    return released;
  }
}
