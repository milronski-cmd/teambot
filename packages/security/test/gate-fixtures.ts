import { callWithApproval, newId, nowIso, type AgentDefinition, type ApprovalScope, type ToolCall, type ToolDescriptor, type ToolHandler, type ToolResult } from "@teambot/contracts";
import { Db } from "@teambot/store";
import { createApprovalService, createAuditLog, createToolGate, type GlobalPolicy, type SecurityApprovalService, type SecurityToolGate, type ToolGateDeps } from "../src/index.ts";
import { makeBus, tick } from "./helpers.ts";

export function tool(id: string, over: Partial<ToolDescriptor> = {}): ToolDescriptor {
  return { id, name: id, description: `${id} tool`, inputSchema: {}, capabilities: [], action: "read", source: "core", requiresChangeProposal: false, deferred: false, ...over };
}

export function setup(opts: { policy?: GlobalPolicy; db?: Db; extra?: Partial<ToolGateDeps> } = {}) {
  const { db, bus, seen } = makeBus(opts.db);
  const audit = createAuditLog({ db });
  const approvals = createApprovalService({ db, events: bus, audit });
  const gate = createToolGate({ db, events: bus, audit, approvals, ...(opts.policy ? { policy: opts.policy } : {}), ...opts.extra });
  return { db, bus, seen, audit, approvals, gate };
}

export function callOf(agent: AgentDefinition, toolId: string, input: Record<string, unknown> = {}, over: Partial<ToolCall> = {}): ToolCall {
  return { id: newId("tcl"), runId: "run_1", agentId: agent.id, toolId, input, at: nowIso(), ...over };
}

export const ctxOf = (agent: AgentDefinition, over: { runId?: string; taskId?: string; signal?: AbortSignal } = {}) => ({ agent, runId: over.runId ?? "run_1", ...over });

/** The way the engine and the MCP server call the gate: callWithApproval, with a person deciding on the card. */
export async function callDecided(
  gate: SecurityToolGate,
  approvals: SecurityApprovalService,
  call: ToolCall,
  ctx: ReturnType<typeof ctxOf>,
  decision?: { approve: boolean; scope?: ApprovalScope },
): Promise<ToolResult> {
  const decider = decision
    ? (async () => {
        for (let i = 0; i < 200; i++) {
          const p = approvals.pending().find((a) => a.payload.callId === call.id || a.agentId === call.agentId);
          if (p) return approvals.decide(p.id, decision.approve, decision.scope ?? "once", "phone");
          await tick(1);
        }
        return undefined;
      })()
    : undefined;
  const res = await callWithApproval(gate, approvals, call, ctx);
  await decider;
  return res;
}

export const ok: ToolHandler = async (input) => ({ echo: input });

/** Every action kind allowed, for tests about the other layers. */
export const FREE = { read: "always", internal: "always", write: "always", publish: "always", "spend-money": "always", "message-people": "always", "system-change": "always" } as const;
