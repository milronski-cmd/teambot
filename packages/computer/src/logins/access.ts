import { loginUsableBy, type AgentDefinition, type Login } from "@teambot/contracts";

/**
 * Browser-session logins whose session may go into this agent's browser: the one shared rule loginUsableBy (the
 * login lists the agent OR the agent lists the login). Without the agent definition only the login's own grant
 * counts. A login without sites owns no cookies, so it is skipped.
 */
export function permittedLogins(all: Login[], agentId: string, agent?: Pick<AgentDefinition, "id" | "access">): Login[] {
  return all.filter((l) =>
    l.kind === "browser-session" &&
    l.sites.length > 0 &&
    (agent ? loginUsableBy(l, agent) : l.allowedAgentIds.includes(agentId)));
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
