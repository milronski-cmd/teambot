import { acpDriver, KNOWN_ACP_AGENTS } from "./acp.ts";
import { claudeDriver } from "./claude.ts";
import { codexDriver } from "./codex.ts";
import { makeShared } from "./shared.ts";
import type { AcpAgentConfig, DriversDeps, ManagedDriver } from "./types.ts";

/**
 * All external agent drivers: Claude Code ("cli:claude-code"), Codex ("cli:codex") and the ACP agents ("acp:<name>").
 * Every driver is returned whether or not its CLI is installed; available() says which ones can run.
 */
export function createDrivers(deps: DriversDeps = {}): ManagedDriver[] {
  const shared = makeShared(deps);
  const out: ManagedDriver[] = [];
  if (deps.claude !== false) out.push(claudeDriver(shared, deps.claude ?? {}));
  if (deps.codex !== false) out.push(codexDriver(shared, deps.codex ?? {}));
  const agents = new Map<string, AcpAgentConfig>();
  if (deps.acpDefaults !== false) for (const a of KNOWN_ACP_AGENTS) agents.set(a.name, a);
  for (const a of deps.acp ?? []) agents.set(a.name, { ...agents.get(a.name), ...a });
  for (const a of agents.values()) out.push(acpDriver(shared, a));
  return out;
}

export { createClaudeCodeDriver, claudeToolId, CLAUDE_DRIVER_ID, type ClaudeDriverDeps } from "./claude.ts";
export { createCodexDriver, codexWindows, CODEX_DRIVER_ID, type CodexDriverDeps } from "./codex.ts";
export { createAcpDriver, KNOWN_ACP_AGENTS, type AcpDriverDeps } from "./acp.ts";
export { locateCli, launchFromShim, type Launch } from "./proc.ts";
export type {
  AcpAgentConfig, ClaudeCodeOptions, CodexOptions, CommonDeps, DriverRunRequestWithContext, DriversDeps, ManagedDriver, UsageWindow,
} from "./types.ts";
