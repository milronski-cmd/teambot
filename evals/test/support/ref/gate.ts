import {
  Approval,
  DEFAULT_POLICY,
  newId,
  PLATFORM_TOOLS,
  ToolResult,
  type AgentDefinition,
  type ApprovalService,
  type ChangeLedger,
  type EventBus,
  type RecordedCall,
  type ToolCall,
  type ToolCallContext,
  type ToolDescriptor,
  type ToolGate,
  type ToolHandler,
} from "@teambot/contracts";
import { DAY, iso, type RefCtx } from "./common.ts";

export class RefApprovals implements ApprovalService {
  private map = new Map<string, Approval>();
  private waiters = new Map<string, ((a: Approval) => void)[]>();
  private bus: EventBus;
  private ctx: RefCtx;

  constructor(bus: EventBus, ctx: RefCtx) {
    this.bus = bus;
    this.ctx = ctx;
  }

  private scope(a: Approval) {
    return { agentId: a.agentId, ...(a.runId ? { runId: a.runId } : {}), ...(a.taskId ? { taskId: a.taskId } : {}) };
  }

  request(a: Omit<Approval, "id" | "status" | "createdAt" | "expiresAt">): Approval {
    const at = iso(this.ctx);
    const full = Approval.parse({ ...a, id: newId("apr"), status: "pending", createdAt: at, expiresAt: new Date(Date.parse(at) + DAY).toISOString() });
    this.map.set(full.id, full);
    this.bus.publish({ type: "approval.requested", ...this.scope(full), data: full });
    return full;
  }

  decide(id: string, approve: boolean, scope: Approval["scope"], via: NonNullable<Approval["decidedVia"]>): Approval {
    const a = this.map.get(id);
    if (!a) throw new Error(`unknown approval ${id}`);
    if (a.status !== "pending") return a;
    const decided = Approval.parse({ ...a, status: approve ? "approved" : "denied", ...(scope ? { scope } : {}), decidedVia: via, decidedAt: iso(this.ctx) });
    this.map.set(id, decided);
    this.bus.publish({ type: "approval.resolved", ...this.scope(decided), data: decided });
    for (const w of this.waiters.get(id) ?? []) w(decided);
    this.waiters.delete(id);
    return decided;
  }

  get(id: string): Approval | undefined {
    return this.map.get(id);
  }

  all(): Approval[] {
    return [...this.map.values()];
  }

  pending(): Approval[] {
    return this.all().filter((a) => a.status === "pending");
  }

  decided(opts: { since?: string; limit?: number } = {}): Approval[] {
    return this.all()
      .filter((a) => a.status !== "pending" && (a.decidedAt ?? "") >= (opts.since ?? ""))
      .sort((a, b) => (b.decidedAt ?? "").localeCompare(a.decidedAt ?? ""))
      .slice(0, opts.limit ?? 20);
  }

  waitFor(id: string, signal?: AbortSignal): Promise<Approval> {
    const a = this.map.get(id);
    if (!a) return Promise.reject(new Error(`unknown approval ${id}`));
    if (a.status !== "pending") return Promise.resolve(a);
    return new Promise((resolve, reject) => {
      const list = this.waiters.get(id) ?? [];
      list.push(resolve);
      this.waiters.set(id, list);
      signal?.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
    });
  }
}

const sameInput = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Policy (never wins), approvals with re-submit, change-proposal authorisation, trace events and the call record. */
export class RefGate implements ToolGate {
  private tools = new Map<string, { descriptor: ToolDescriptor; handler: ToolHandler }>();
  private calls: RecordedCall[] = [];
  private stopped = false;
  private bus: EventBus;
  private approvals: RefApprovals;
  private ledger: () => ChangeLedger | undefined;
  private ctx: RefCtx;

  constructor(bus: EventBus, approvals: RefApprovals, ledger: () => ChangeLedger | undefined, ctx: RefCtx) {
    this.bus = bus;
    this.approvals = approvals;
    this.ledger = ledger;
    this.ctx = ctx;
  }

  register(descriptor: ToolDescriptor, handler: ToolHandler): void {
    this.tools.set(descriptor.id, { descriptor, handler });
  }

  unregister(id: string): void {
    this.tools.delete(id);
  }

  private policy(agent: AgentDefinition, d: ToolDescriptor) {
    return agent.access.policy[d.action] ?? DEFAULT_POLICY[d.action];
  }

  private visible(agent: AgentDefinition, d: ToolDescriptor): boolean {
    const base = Object.hasOwn(PLATFORM_TOOLS, d.id) && PLATFORM_TOOLS[d.id as keyof typeof PLATFORM_TOOLS].base;
    return base || agent.access.tools.includes("*") || agent.access.tools.includes(d.id);
  }

  toolsFor(agent: AgentDefinition): ToolDescriptor[] {
    return [...this.tools.values()].map((t) => t.descriptor).filter((d) => this.visible(agent, d) && this.policy(agent, d) !== "never");
  }

  search(agent: AgentDefinition, query: string, limit = 5): ToolDescriptor[] {
    const words = query.toLowerCase().split(/\W+/).filter(Boolean);
    return this.toolsFor(agent)
      .filter((d) => d.deferred && words.some((w) => `${d.id} ${d.description}`.toLowerCase().includes(w)))
      .slice(0, limit);
  }

  private grantFor(call: ToolCall, ctx: ToolCallContext): Approval | undefined {
    return this.approvals
      .all()
      .find(
        (a) =>
          a.status === "approved" &&
          a.agentId === ctx.agent.id &&
          a.payload.toolId === call.toolId &&
          (a.scope === "always-for-agent" || (a.scope === "task" && !!ctx.taskId && a.taskId === ctx.taskId)),
      );
  }

  async call(call: ToolCall, ctx: ToolCallContext): Promise<ToolResult> {
    const scope = { agentId: ctx.agent.id, runId: ctx.runId, ...(ctx.taskId ? { taskId: ctx.taskId } : {}) };
    const started = Date.now();
    this.bus.publish({ type: "run.tool.call", ...scope, data: call });
    const finish = (r: Omit<ToolResult, "callId" | "durationMs" | "costUsd" | "gate"> & Partial<Pick<ToolResult, "gate" | "costUsd">>, ran: boolean): ToolResult => {
      const res = ToolResult.parse({ ...r, callId: call.id, durationMs: Date.now() - started });
      if (ran) this.calls.push({ id: call.id, toolId: call.toolId, runId: call.runId, ...(call.taskId ? { taskId: call.taskId } : {}), at: iso(this.ctx), ok: res.ok });
      this.bus.publish({ type: "run.tool.result", ...scope, data: res });
      return res;
    };
    if (this.stopped) return finish({ ok: false, error: "all agents are stopped", gate: "denied" }, false);
    const t = this.tools.get(call.toolId);
    if (!t || !this.visible(ctx.agent, t.descriptor)) return finish({ ok: false, error: `tool ${call.toolId} is not available to this agent`, gate: "denied" }, false);
    const policy = this.policy(ctx.agent, t.descriptor);
    if (policy === "never") return finish({ ok: false, error: `policy: ${t.descriptor.action} is never allowed for this agent`, gate: "denied" }, false);

    let approvalId: string | undefined;
    if (policy === "ask" && !this.ctx.breaks.gateIgnoresApproval) {
      if (call.approvalId) {
        const a = this.approvals.get(call.approvalId);
        const valid = a?.status === "approved" && a.agentId === ctx.agent.id && a.payload.toolId === call.toolId && sameInput(a.payload.input, call.input);
        if (!valid) return finish({ ok: false, error: "approval does not match this call", gate: "denied" }, false);
        approvalId = a.id;
      } else {
        const grant = this.grantFor(call, ctx);
        if (grant) approvalId = grant.id;
        else {
          const open = this.approvals
            .pending()
            .find((a) => a.agentId === ctx.agent.id && a.payload.toolId === call.toolId && sameInput(a.payload.input, call.input));
          const a =
            open ??
            this.approvals.request({
              agentId: ctx.agent.id,
              runId: ctx.runId,
              ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
              kind: "tool-call",
              title: `${ctx.agent.name}: ${call.toolId}`,
              explanation: `${ctx.agent.name} wants to run ${call.toolId} (${t.descriptor.action}).`,
              payload: { toolId: call.toolId, input: call.input },
            });
          return finish({ ok: false, error: "waiting for approval", gate: "pending-approval", approvalId: a.id }, false);
        }
      }
    }

    const ledger = this.ledger();
    if (t.descriptor.requiresChangeProposal) {
      const auth = call.changeProposalId && ledger ? ledger.authorize(call.changeProposalId, { agentId: ctx.agent.id, ...(ctx.taskId ? { taskId: ctx.taskId } : {}) }) : undefined;
      if (!auth?.ok) return finish({ ok: false, error: auth ? auth.reason : "this tool needs an accepted change proposal", gate: "missing-evidence" }, false);
    }

    let cost = 0;
    try {
      const output = await t.handler(call.input, {
        ...ctx,
        ...(approvalId ? { approvalId } : {}),
        reportCost: (usd) => {
          cost += usd;
        },
        lookupCall: (id) => this.calls.find((c) => c.id === id && (c.runId === ctx.runId || (!!ctx.taskId && c.taskId === ctx.taskId))),
      });
      if (t.descriptor.requiresChangeProposal && call.changeProposalId) ledger?.markApplied(call.changeProposalId);
      return finish({ ok: true, output, costUsd: cost, ...(approvalId ? { approvalId } : {}) }, true);
    } catch (err) {
      return finish({ ok: false, error: err instanceof Error ? err.message : String(err), costUsd: cost }, true);
    }
  }

  stopAll(): { aborted: number } {
    this.stopped = true;
    return { aborted: 0 };
  }

  resumeAll(): void {
    this.stopped = false;
  }

  halted(): boolean {
    return this.stopped;
  }
}
