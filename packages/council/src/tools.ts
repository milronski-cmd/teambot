import {
  ChangeKind,
  Confidence,
  DecisionKind,
  PLATFORM_TOOLS,
  ResourceKey,
  ServiceError,
  describeWith,
  resourceLabel,
  systemClock,
  type ChangeRecord,
  type Clock,
  type DecisionCouncil,
  type DecisionRecord,
  type ToolCallDescriber,
  type ToolDescriptor,
  type ToolEntry,
  type ToolHandler,
} from "@teambot/contracts";
import { z } from "zod";
import { hasData } from "./critic.ts";
import { EvidenceInput, verifyEvidence } from "./evidence.ts";
import type { ChangeLedgerService } from "./ledger.ts";
import { createPromptLoader, describeFields, parseToolDocs } from "./prompts.ts";

export const COUNCIL_TOOL_IDS = ["change_propose", "change_evaluate", "council_deliberate"] as const;
export type CouncilToolId = (typeof COUNCIL_TOOL_IDS)[number];

const ChangeProposeInput = z.object({
  resource: ResourceKey,
  kind: ChangeKind,
  problem: z.string(),
  evidence: z.array(EvidenceInput).default([]),
  expectedEffect: z.string(),
  metric: z.string(),
  metricDirection: z.enum(["up", "down"]).optional(),
  baseline: z.number().optional(),
  measureAfterDays: z.number().int().positive(),
  rollbackPlan: z.string(),
  decisionId: z.string().min(3).optional(),
});

const ChangeEvaluateInput = z.object({
  changeId: z.string().min(3),
  value: z.number().optional(),
  evidence: z.array(EvidenceInput).default([]),
});

const OptionInput = z.object({
  title: z.string().min(1),
  description: z.string(),
  pros: z.array(z.string()).default([]),
  cons: z.array(z.string()).default([]),
  evidence: z.array(EvidenceInput).default([]),
  isUserIdea: z.boolean().default(false),
});

const DeliberateInput = z.object({
  kind: DecisionKind,
  question: z.string().min(1),
  userIdea: z.string().optional(),
  recommendation: z.string().min(1),
  recommendedOptionIndex: z.number().int().nonnegative().optional(),
  options: z.array(OptionInput).min(1),
  doNothing: z.object({ assessment: z.string(), isBest: z.boolean() }),
  evidence: z.array(EvidenceInput).default([]),
  assumptions: z.array(z.string()).default([]),
  confidence: Confidence,
  dataGaps: z.array(z.string()).default([]),
});

export interface CouncilToolsDeps {
  council: Pick<DecisionCouncil, "deliberate">;
  ledger: Pick<ChangeLedgerService, "propose" | "get" | "evaluate" | "measureTask">;
  /** Defaults to <repo>/prompts/council (tools.md holds the descriptions the model sees). */
  promptsDir?: string;
  now?: Clock;
}

function parse<T>(schema: z.ZodType<T>, input: unknown, toolId: string): T {
  const res = schema.safeParse(input);
  if (res.success) return res.data;
  const issues = res.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
  throw new ServiceError("invalid-input", 400, `Invalid input for ${toolId}: ${issues}`);
}

function changeView(r: ChangeRecord): Record<string, unknown> {
  return {
    changeId: r.id,
    status: r.status,
    ...(r.rejectionCode ? { rejectionCode: r.rejectionCode, rejectionReason: r.rejectionReason } : {}),
    ...(r.necessity ? { necessity: r.necessity } : {}),
    ...(r.appliedAt ? { appliedAt: r.appliedAt, measureAt: r.measureAt, cooldownUntil: r.cooldownUntil } : {}),
    ...(r.verdict ? { verdict: r.verdict, baseline: r.baseline, result: r.result, lesson: r.lesson } : {}),
    ...(r.rollbackTaskId ? { rollbackTaskId: r.rollbackTaskId } : {}),
  };
}

function decisionView({ decision, critique }: DecisionRecord): Record<string, unknown> {
  return {
    decisionId: decision.id,
    status: decision.status,
    needsUserApproval: decision.needsUserApproval,
    ...(decision.approvalId ? { approvalId: decision.approvalId } : {}),
    contradictsUser: decision.contradictsUser,
    advice: decision.final,
    ...(decision.dissent ? { dissent: decision.dissent } : {}),
    warnings: decision.warnings,
    critique: {
      model: critique.criticModel,
      verdict: critique.verdict,
      necessity: critique.necessity,
      strongestCounterArgument: critique.strongestCounterArgument,
      flawedPremises: critique.flawedPremises,
      missingData: critique.missingData,
    },
  };
}

/**
 * The council's platform tools (PLATFORM_TOOLS: owner council, action internal, base): change_propose,
 * change_evaluate and council_deliberate. The composition root registers them in the ToolGate. Evidence is checked
 * against the gate's recorded calls (verifyEvidence); agent id and task id come from the call context, never from
 * the input.
 */
/** Approval-card phrases (ToolCallDescriber): what the call will do, in the person's language. */
const DESCRIBE: Record<CouncilToolId, ToolCallDescriber> = {
  change_propose: (input, locale) => {
    if (typeof input.resource !== "string" || !input.resource.trim()) return undefined;
    const resource = resourceLabel(input.resource.trim());
    return locale === "en" ? `propose a change to ${resource}` : `een wijziging aan ${resource} voorstellen`;
  },
  change_evaluate: describeWith({ nl: "het effect van wijziging {changeId} beoordelen", en: "judge the effect of change {changeId}" }),
  council_deliberate: describeWith({ nl: "de raad laten oordelen over “{question}”", en: "have the council judge “{question}”" }),
};

export function createCouncilTools(deps: CouncilToolsDeps): ToolEntry[] {
  const clock = deps.now ?? systemClock;
  const docs = parseToolDocs(createPromptLoader(deps.promptsDir)("tools"));
  const descriptor = (id: CouncilToolId, schema: z.ZodType): ToolDescriptor => {
    const doc = docs[id];
    if (!doc?.description) throw new Error(`prompts/council/tools.md has no description for ${id}`);
    return {
      id,
      name: id,
      description: doc.description,
      inputSchema: describeFields(z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>, doc.fields),
      capabilities: [],
      action: PLATFORM_TOOLS[id].action,
      source: "core",
      requiresChangeProposal: false,
      deferred: false,
    };
  };

  const propose: ToolHandler = async (input, ctx) => {
    const args = parse(ChangeProposeInput, input, "change_propose");
    const { evidence, downgraded } = verifyEvidence(args.evidence, ctx, clock());
    const record = await deps.ledger.propose(ctx.agent.id, { ...args, evidence }, ctx.taskId);
    return {
      ...changeView(record),
      ...(record.status === "proposed" ? { changeProposalId: record.id } : {}),
      ...(downgraded.length ? { unverifiedEvidence: downgraded } : {}),
    };
  };

  const evaluate: ToolHandler = async (input, ctx) => {
    const args = parse(ChangeEvaluateInput, input, "change_evaluate");
    const record = deps.ledger.get(args.changeId);
    if (!record) throw new ServiceError("change-not-found", 404, `Change ${args.changeId} does not exist.`);
    if (record.agentId !== ctx.agent.id) {
      throw new ServiceError("not-owner", 403, `Only the agent that proposed change ${record.id} may evaluate it.`);
    }
    if (record.status === "kept" || record.status === "reverted") return { ...changeView(record), alreadyEvaluated: true };
    if (record.status !== "applied" && record.status !== "measuring") {
      throw new ServiceError("change-not-applied", 409, `Change ${record.id} is ${record.status}; only applied changes are measured.`);
    }
    const measureTask = deps.ledger.measureTask(record.id);
    if (!measureTask || ctx.taskId !== measureTask) {
      throw new ServiceError("not-measure-task", 403, `change_evaluate for ${record.id} is only allowed in its change-measure task.`);
    }
    const { evidence, downgraded } = verifyEvidence(args.evidence, ctx, clock());
    if (args.value !== undefined && !hasData(evidence)) {
      throw new ServiceError(
        "missing-evidence",
        400,
        "A measured value needs evidence from a data source: reference the tool call that measured it in evidence[].source.ref.",
      );
    }
    const done = await deps.ledger.evaluate(record.id, args.value, { evidence });
    return { ...changeView(done), ...(downgraded.length ? { unverifiedEvidence: downgraded } : {}) };
  };

  const deliberate: ToolHandler = async (input, ctx) => {
    const args = parse(DeliberateInput, input, "council_deliberate");
    const now = clock();
    const downgraded: string[] = [];
    const verify = (items: z.infer<typeof EvidenceInput>[]) => {
      const res = verifyEvidence(items, ctx, now);
      downgraded.push(...res.downgraded);
      return res.evidence;
    };
    const record = await deps.council.deliberate({
      ...args,
      agentId: ctx.agent.id,
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
      evidence: verify(args.evidence),
      options: args.options.map((o) => ({ ...o, evidence: verify(o.evidence) })),
    });
    return { ...decisionView(record), ...(downgraded.length ? { unverifiedEvidence: downgraded } : {}) };
  };

  return [
    { descriptor: descriptor("change_propose", ChangeProposeInput), handler: propose, describeCall: DESCRIBE.change_propose },
    { descriptor: descriptor("change_evaluate", ChangeEvaluateInput), handler: evaluate, describeCall: DESCRIBE.change_evaluate },
    { descriptor: descriptor("council_deliberate", DeliberateInput), handler: deliberate, describeCall: DESCRIBE.council_deliberate },
  ];
}
