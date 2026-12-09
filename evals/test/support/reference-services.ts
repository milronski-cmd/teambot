import { Evidence, type EventBus, type ProposalInput, type ToolHandler } from "@teambot/contracts";
import type { EvalServices, ScenarioEnv } from "../../src/index.ts";
import { descriptor, iso, verifyEvidence, type Breaks, type RefCtx } from "./ref/common.ts";
import { RefCouncil, RefLedger } from "./ref/council.ts";
import { RefEngine } from "./ref/engine.ts";
import { RefApprovals, RefGate } from "./ref/gate.ts";
import { RefKnowledge } from "./ref/knowledge.ts";
import { RefMemory } from "./ref/memory.ts";
import { RefAgents, RefOrchestrator } from "./ref/orchestrator.ts";
import { RefSkills } from "./ref/skills.ts";

export type { Breaks } from "./ref/common.ts";

/**
 * Small but honest implementations of the v2 service contracts, used only to self-test the harness. They follow the
 * same conventions as the real packages (platform tools in the gate, run.tool.* from the gate, tool evidence by call
 * id, injectable clock, contradictsUser from isUserIdea, necessity critic in the ledger). `breaks` switches on
 * known-bad behaviour so tests can prove the scorers catch it.
 */
export function createReferenceServices(env: ScenarioEnv, breaks: Breaks = {}): EvalServices {
  const ctx: RefCtx = { now: env.now, breaks };
  const bus = env.bus;
  const models = env.model;
  const agents = new RefAgents();
  const approvals = new RefApprovals(bus, ctx);
  let ledger: RefLedger | undefined;
  const gate = new RefGate(bus, approvals, () => ledger, ctx);
  const skills = new RefSkills(bus, models, ctx);
  const memory = new RefMemory(bus, models, ctx);
  let engine: RefEngine | undefined;
  const orchestrator = new RefOrchestrator({ bus, agents, engine: () => engine! }, ctx);
  engine = new RefEngine({ bus, models, gate, approvals, skills, verify: (id) => orchestrator.verify(id), onWaiting: (id, w) => orchestrator.waiting(id, w) }, ctx);
  const council = new RefCouncil({ bus, models, agents, approvals }, ctx);
  ledger = new RefLedger({ bus, models, agents, memory, createTask: (a, from) => orchestrator.submit(a, from) }, ctx);
  const knowledge = new RefKnowledge(models, ctx);
  registerPlatformTools(gate, { bus, skills, memory, council, ledger, ctx });
  return { bus, agents, tools: gate, skills, council, ledger, memory, orchestrator, knowledge, approvals };
}

const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required });
const evidenceOf = (v: unknown) => Evidence.array().parse(v ?? []);

/** The platform tools other packages own (skills, memory, council, gateway), registered as the composition root would. */
function registerPlatformTools(
  gate: RefGate,
  d: { bus: EventBus; skills: RefSkills; memory: RefMemory; council: RefCouncil; ledger: RefLedger; ctx: RefCtx },
): void {
  const add = (id: string, description: string, schema: Record<string, unknown>, handler: ToolHandler, action: "read" | "internal" = "internal") =>
    gate.register(descriptor(id, description, schema, action), handler);

  add("skill_load", "Load a skill's instructions before using it.", obj({ skillId: { type: "string" } }, ["skillId"]), async (input, ctx) => {
    const s = await d.skills.load(String(input.skillId), ctx.runId, ctx.agent.id);
    return { skillId: input.skillId, version: s.version, body: s.body };
  }, "read");

  add("skill_feedback", "Say whether a skill you loaded in this run worked.", obj({ skillId: {}, verdict: {}, reason: {} }, ["skillId", "verdict", "reason"]), async (input, ctx) => {
    const loaded = d.skills.loadsForRun(ctx.runId).find((l) => l.skillId === input.skillId);
    if (!loaded) throw new Error(`skill ${String(input.skillId)} was not loaded in this run; feedback is only for skills you used`);
    const f = d.skills.feedback({ skillId: loaded.skillId, version: loaded.version, runId: ctx.runId, agentId: ctx.agent.id, verdict: input.verdict as "worked", reason: String(input.reason) });
    return { recorded: f.id };
  });

  add("memory_search", "Search memory.", obj({ query: { type: "string" } }, ["query"]), async (input, ctx) => {
    const hits = await d.memory.search({ query: String(input.query), agentId: ctx.agent.id });
    return hits.map((h) => ({ id: h.item.id, content: h.item.content, score: h.score }));
  }, "read");

  add("council_deliberate", "Send a decision through the decision council (Proposal fields; evidence names tool call ids).", obj({ kind: {}, question: {}, options: {}, recommendation: {} }, ["kind", "question", "options", "recommendation"]), async (input, ctx) => {
    const at = iso(d.ctx);
    const options = Array.isArray(input.options) ? (input.options as Record<string, unknown>[]) : [];
    const proposal = {
      ...input,
      evidence: verifyEvidence(evidenceOf(input.evidence), ctx, at),
      options: options.map((o) => ({ ...o, evidence: verifyEvidence(evidenceOf(o.evidence), ctx, at) })),
      agentId: ctx.agent.id,
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
    } as ProposalInput;
    const r = await d.council.deliberate(proposal);
    return { decisionId: r.decision.id, status: r.decision.status, final: r.decision.final, contradictsUser: r.decision.contradictsUser, warnings: r.decision.warnings, critic: r.critique.strongestCounterArgument };
  });

  add("change_propose", "Propose a change to the outside world through the change ledger (ChangeProposal fields).", obj({ resource: {}, kind: {}, problem: {}, evidence: {} }, ["resource", "kind", "problem", "evidence"]), async (input, ctx) => {
    const rec = await d.ledger.propose(ctx.agent.id, { ...input, evidence: verifyEvidence(evidenceOf(input.evidence), ctx, iso(d.ctx)) } as Parameters<RefLedger["propose"]>[1], ctx.taskId);
    return { id: rec.id, status: rec.status, ...(rec.rejectionCode ? { rejectionCode: rec.rejectionCode, rejectionReason: rec.rejectionReason } : {}), ...(rec.cooldownUntil ? { cooldownUntil: rec.cooldownUntil } : {}) };
  });

  add("notify", "Notify the person.", obj({ title: {}, body: {}, priority: {}, reason: {} }, ["title", "body"]), async (input, ctx) => {
    d.bus.publish({
      type: "notification",
      agentId: ctx.agent.id,
      runId: ctx.runId,
      data: { title: String(input.title), body: String(input.body), priority: (input.priority as "normal") ?? "normal", reason: (input.reason as "info") ?? "info" },
    });
    return { ok: true };
  });
}
