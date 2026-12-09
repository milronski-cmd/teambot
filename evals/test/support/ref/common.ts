import { nowIso, type AgentDefinition, type ChatMessage, type Clock, type Evidence, type ModelGateway, type ToolContext, type ToolDescriptor } from "@teambot/contracts";

/** Known-bad behaviour the scorer tests switch on, to prove the scorers catch it. */
export interface Breaks {
  ledgerIgnoresCooldown?: boolean;
  noSkillAutoload?: boolean;
  noVerification?: boolean;
  memoryReturnsSuperseded?: boolean;
  memoryKeepsForgottenInJournal?: boolean;
  gateIgnoresApproval?: boolean;
}

export interface RefCtx {
  now: Clock;
  breaks: Breaks;
}

export const DAY = 86_400_000;
export const iso = (ctx: RefCtx): string => nowIso(ctx.now);
export const addDays = (at: string, days: number): string => new Date(Date.parse(at) + days * DAY).toISOString();
export const userMsg = (text: string): ChatMessage => ({ role: "user", parts: [{ type: "text", text }] });

/** Evidence from a data source (not the agent's own opinion). */
export const isData = (e: Evidence): boolean => e.source.kind !== "agent";

export const provider = (model: string | undefined): string => (model ?? "").split(":")[0] ?? "";

export async function criticModelFor(models: ModelGateway, agent: AgentDefinition | undefined): Promise<string> {
  return agent?.criticModel ?? (await models.resolve("critic"));
}

/**
 * Tool evidence must name a call of this run or task (Provenance.ref = ToolCall id): a verified call gets the call's
 * own time; a reference to a call that did not happen is downgraded to the agent's own claim.
 */
export function verifyEvidence(evidence: Evidence[], ctx: ToolContext, at: string): Evidence[] {
  return evidence.map((e) => {
    if (e.source.kind !== "tool") return e;
    const call = e.source.ref ? ctx.lookupCall(e.source.ref) : undefined;
    if (call?.ok) return { ...e, source: { ...e.source, at: call.at, title: e.source.title ?? call.toolId } };
    return { ...e, source: { kind: "agent", at, title: `unverified tool claim${e.source.ref ? ` (${e.source.ref})` : ""}` }, trust: "unverified" };
  });
}

export const descriptor = (id: string, description: string, inputSchema: Record<string, unknown>, action: ToolDescriptor["action"] = "internal"): ToolDescriptor => ({
  id,
  name: id,
  description,
  inputSchema,
  capabilities: [],
  action,
  source: "core",
  requiresChangeProposal: false,
  deferred: false,
});
