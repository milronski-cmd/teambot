import {
  Critique,
  Proposal,
  ServiceError,
  newId,
  nowIso,
  systemClock,
  type AgentDefinition,
  type AgentRegistry,
  type ApprovalService,
  type AutonomyLevel,
  type Clock,
  type Decision,
  type DecisionCouncil,
  type DecisionRecord,
  type EventBus,
  type Evidence,
  type Locale,
  type MemoryService,
  type ModelGateway,
  type ModelRef,
  type ProposalInput,
  type TeamBotEvent,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { z } from "zod";
import { criticCandidates, hasData, proposerModels, runCritic } from "./critic.ts";
import { t } from "./i18n.ts";
import { createPromptLoader } from "./prompts.ts";
import { listLimit, migrate } from "./schema.ts";

export type DecisionKind = Proposal["kind"];

/**
 * Lowest agent autonomy level at which the council may settle a decision of this kind without the user;
 * "never" means the user always decides.
 */
export type DecideAloneFrom = Partial<Record<DecisionKind, AutonomyLevel | "never">>;

export const DEFAULT_DECIDE_ALONE_FROM: Record<DecisionKind, AutonomyLevel | "never"> = {
  other: 2,
  strategy: 3,
  money: 3,
  reputation: 3,
  public: 3,
  irreversible: "never",
};

export interface DecisionCouncilDeps {
  db: Db;
  events: EventBus;
  models: Pick<ModelGateway, "generate" | "resolve">;
  /** Looks up the proposing agent: its models (for provider independence), criticModel and autonomy. */
  agents: Pick<AgentRegistry, "get">;
  /** Decisions that need the person become an approval of kind "decision" with payload { decisionId }. */
  approvals: Pick<ApprovalService, "request">;
  /** Lessons relevant to the question are shown to the critic. */
  memory?: Pick<MemoryService, "search">;
  /** Extra critic candidates tried after agent.criticModel and before ModelGateway role "critic". */
  criticModels?: ModelRef[];
  decideAloneFrom?: DecideAloneFrom;
  /** Defaults to <repo>/prompts/council. */
  promptsDir?: string;
  /**
   * Settings.locale, read when the text is written: the language of the decision texts, warnings, the critic's findings and the approval card. The person reads these, so they follow
   * the dashboard's language, not the agent's (CONTRACT-DECISIONS section 16). Default "nl".
   */
  locale?: () => Locale;
  now?: Clock;
}

export interface DecisionCouncilService extends DecisionCouncil {
  /** Newest first; limit defaults to 100 (max 1000). */
  list(filter?: { status?: Decision["status"]; limit?: number }): Decision[];
  records(filter?: { status?: Decision["status"][]; limit?: number }): DecisionRecord[];
  get(decisionId: string): DecisionRecord | undefined;
  /** An approved decision has been carried out (the ledger calls this when a change with its decisionId is applied). Idempotent. */
  markExecuted(decisionId: string): Decision;
  /** Stops following approval.resolved events. */
  close(): void;
}

const CriticOutput = z.object({
  strongestCounterArgument: z.string(),
  flawedPremises: z.array(z.string()).default([]),
  missingData: z.array(z.string()).default([]),
  necessity: z.enum(["needed", "questionable", "not-needed"]),
  verdict: z.enum(["agree", "disagree", "needs-data"]),
  notes: z.string().default(""),
});
const CRITIC_JSON_SCHEMA = z.toJSONSchema(CriticOutput, { io: "input" }) as Record<string, unknown>;

export const EVIDENCE_GATE_MODEL = "engine:evidence-gate";
export const NO_CRITIC_MODEL = "engine:no-critic";

const HISTORY_SIZE = 5;

interface Row {
  id: string;
  proposal: string;
  critique: string;
  decision: string;
  warnings: string;
  approval_id: string | null;
}

/** Key under which decisions on "the same question" are found again. */
export function questionKey(question: string): string {
  return question
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\s?!.]+$/, "")
    .trim();
}

function formatEvidence(e: Evidence): string {
  const src = e.source.title ?? e.source.ref ?? e.source.kind;
  return `${e.claim}${e.value ? `: ${e.value}` : ""} (${src})`;
}

function invalid(message: string): ServiceError {
  return new ServiceError("invalid-proposal", 400, message);
}

/** Rules the Proposal schema cannot express; they replace guessing the recommended option from text. */
function checkProposal(p: Proposal): void {
  const idx = p.recommendedOptionIndex;
  if (idx !== undefined && idx >= p.options.length) {
    throw invalid(`recommendedOptionIndex ${idx} is out of range: there are ${p.options.length} options (index starts at 0).`);
  }
  if (p.doNothing.isBest && idx !== undefined) {
    throw invalid("Leave recommendedOptionIndex out when doing nothing is best (doNothing.isBest is true).");
  }
  if (!p.doNothing.isBest && idx === undefined) {
    throw invalid("Set recommendedOptionIndex to the recommended option, or set doNothing.isBest when doing nothing is best.");
  }
  if (p.userIdea?.trim() && !p.options.some((o) => o.isUserIdea)) {
    throw invalid("The user's idea must be one of the options, marked isUserIdea, so it is evaluated like every other option.");
  }
}

export function createDecisionCouncil(deps: DecisionCouncilDeps): DecisionCouncilService {
  migrate(deps.db);
  const clock = deps.now ?? systemClock;
  const prompt = createPromptLoader(deps.promptsDir);
  const thresholds = { ...DEFAULT_DECIDE_ALONE_FROM, ...deps.decideAloneFrom };

  const toRecord = (r: Row): DecisionRecord => {
    const decision = JSON.parse(r.decision) as Decision;
    return {
      proposal: JSON.parse(r.proposal) as Proposal,
      critique: JSON.parse(r.critique) as Critique,
      decision: {
        ...decision,
        warnings: decision.warnings ?? (JSON.parse(r.warnings) as string[]),
        ...(decision.approvalId || !r.approval_id ? {} : { approvalId: r.approval_id }),
      },
    };
  };

  const get = (decisionId: string): DecisionRecord | undefined => {
    const r = deps.db.get<Row>("SELECT * FROM council_decisions WHERE id = ?", [decisionId]);
    return r ? toRecord(r) : undefined;
  };

  const select = (statuses: readonly Decision["status"][], limit: number | undefined): DecisionRecord[] => {
    const where = statuses.length ? `WHERE status IN (${statuses.map(() => "?").join(", ")})` : "";
    return deps.db
      .all<Row>(`SELECT * FROM council_decisions ${where} ORDER BY created_at DESC, rowid DESC LIMIT ?`, [...statuses, listLimit(limit)])
      .map(toRecord);
  };

  const publishDecision = (record: DecisionRecord): void => {
    deps.events.publish({
      type: "decision.decided",
      agentId: record.proposal.agentId,
      taskId: record.proposal.taskId,
      data: record.decision,
    });
  };

  const insert = (record: DecisionRecord, publish: boolean): void => {
    const { proposal, critique, decision } = record;
    deps.db.tx(() => {
      deps.db.run(
        `INSERT INTO council_decisions (id, proposal_id, agent_id, task_id, status, approval_id, proposal, critique, decision, warnings,
           kind, question_key, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          decision.id,
          proposal.id,
          proposal.agentId,
          proposal.taskId ?? null,
          decision.status,
          decision.approvalId ?? null,
          JSON.stringify(proposal),
          JSON.stringify(critique),
          JSON.stringify(decision),
          JSON.stringify(decision.warnings),
          proposal.kind,
          questionKey(proposal.question),
          decision.createdAt,
          nowIso(clock),
        ],
      );
      if (publish) publishDecision(record);
    });
  };

  const update = (record: DecisionRecord, publish: boolean): void => {
    const { decision } = record;
    deps.db.tx(() => {
      deps.db.run("UPDATE council_decisions SET status = ?, approval_id = ?, decision = ?, updated_at = ? WHERE id = ?", [
        decision.status,
        decision.approvalId ?? null,
        JSON.stringify(decision),
        nowIso(clock),
        decision.id,
      ]);
      if (publish) publishDecision(record);
    });
  };

  /** Settles a decision that waits for the person; anything else is left as it is. */
  const settle = (decisionId: string, approve: boolean, by: "user" | "council"): void => {
    const record = get(decisionId);
    if (!record || record.decision.status !== "proposed") return;
    record.decision = { ...record.decision, status: approve ? "approved" : "rejected", decidedBy: by };
    update(record, true);
  };

  async function criticContext(proposal: Proposal): Promise<{ history: string; lessons: string }> {
    const earlier = deps.db
      .all<Row>(
        `SELECT * FROM council_decisions WHERE question_key = ? OR (agent_id = ? AND kind = ?)
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
        [questionKey(proposal.question), proposal.agentId, proposal.kind, HISTORY_SIZE],
      )
      .map(toRecord)
      .map(({ proposal: p, critique: c, decision: d }) => ({
        date: d.createdAt.slice(0, 10),
        question: p.question,
        kind: p.kind,
        status: d.status,
        advice: d.final,
        criticVerdict: c.verdict,
        contradictedUser: d.contradictsUser,
      }));
    let lessons: { title?: string; lesson: string; date: string }[] = [];
    if (deps.memory) {
      try {
        const hits = await deps.memory.search({ query: proposal.question, agentId: proposal.agentId, kinds: ["lesson"], limit: HISTORY_SIZE });
        lessons = hits.map((h) => ({ ...(h.item.title ? { title: h.item.title } : {}), lesson: h.item.content, date: h.item.createdAt.slice(0, 10) }));
      } catch {
        lessons = [];
      }
    }
    return { history: JSON.stringify(earlier, null, 2), lessons: JSON.stringify(lessons, null, 2) };
  }

  async function critique(proposal: Proposal, agent: AgentDefinition | undefined, locale: Locale, warnings: string[]) {
    const now = nowIso(clock);
    const proposer = await proposerModels(deps.models, agent);
    if (!proposer.primary) warnings.push(t(locale, "warn.proposerUnknown"));
    const candidates = await criticCandidates(deps.models, agent, deps.criticModels);
    const { id: _id, createdAt: _c, ...view } = proposal;
    const context = candidates.length ? await criticContext(proposal) : undefined;
    const run =
      candidates.length === 0 || !context
        ? undefined
        : await runCritic({
            models: deps.models,
            candidates,
            proposer,
            schema: CriticOutput,
            jsonSchema: CRITIC_JSON_SCHEMA,
            system: prompt("critic.system", { language: t(locale, "prompt.language") }),
            user: prompt("critic.user", {
              today: now.slice(0, 10),
              proposal: JSON.stringify(view, null, 2),
              history: context.history,
              lessons: context.lessons,
            }),
            agentId: proposal.agentId,
          });
    if (run?.ok) {
      if (proposer.primary && !run.independent) {
        warnings.push(t(locale, "warn.sameProvider", { critic: run.model, proposer: proposer.primary }));
      }
      return {
        failed: false,
        critique: Critique.parse({ ...run.value, proposalId: proposal.id, criticModel: run.model, createdAt: now }),
      };
    }
    warnings.push(
      run ? t(locale, "warn.criticFailed", { error: run.errors.join(" | ").slice(0, 500) }) : t(locale, "warn.noCritic"),
    );
    return {
      failed: true,
      critique: Critique.parse({
        proposalId: proposal.id,
        criticModel: run?.tried.join(",") || NO_CRITIC_MODEL,
        strongestCounterArgument: t(locale, "critic.unavailable"),
        necessity: "questionable",
        verdict: "needs-data",
        notes: warnings.join("\n"),
        createdAt: now,
      }),
    };
  }

  function decide(
    proposal: Proposal,
    crit: Critique,
    criticFailed: boolean,
    agent: AgentDefinition | undefined,
    locale: Locale,
    warnings: string[],
  ): Decision {
    const base = { id: newId("dec"), proposalId: proposal.id, createdAt: nowIso(clock), warnings };

    if (crit.verdict === "needs-data" && !criticFailed) {
      const missing = [...new Set([...crit.missingData, ...proposal.dataGaps])];
      return {
        ...base,
        final: t(locale, "final.needsData", { missing: missing.join("; ") || "-" }),
        contradictsUser: false,
        needsUserApproval: false,
        status: "needs-data",
        decidedBy: "council",
      };
    }

    const doNothing = proposal.doNothing.isBest;
    const recommended = doNothing || proposal.recommendedOptionIndex === undefined ? undefined : proposal.options[proposal.recommendedOptionIndex];
    const userIdea = proposal.userIdea?.trim() || proposal.options.filter((o) => o.isUserIdea).map((o) => o.title).join(", ");
    const contradictsUser = userIdea.length > 0 && !recommended?.isUserIdea;
    const criticObjects = crit.verdict === "disagree" || (crit.necessity === "not-needed" && !doNothing);

    const seen = new Set<string>();
    const evidenceText = [...proposal.evidence, ...proposal.options.flatMap((o) => o.evidence)]
      .map(formatEvidence)
      .filter((s) => (seen.has(s) ? false : (seen.add(s), true)))
      .slice(0, 6);
    const alternatives = proposal.options.filter((o) => o !== recommended).map((o) => o.title);

    const lines = [
      doNothing
        ? t(locale, "final.doNothing", { assessment: proposal.doNothing.assessment })
        : t(locale, "final.recommend", { recommendation: proposal.recommendation }),
    ];
    if (contradictsUser) lines.push(t(locale, "final.contradictsUser", { userIdea }));
    if (evidenceText.length) lines.push(t(locale, "final.evidence", { items: evidenceText.join("; ") }));
    if (alternatives.length) lines.push(t(locale, "final.alternatives", { list: alternatives.join("; ") }));

    const threshold = thresholds[proposal.kind];
    const autonomy = agent?.autonomy ?? 0;
    const byPolicy = threshold === "never" || autonomy < threshold;
    const needsUserApproval = doNothing
      ? criticObjects || contradictsUser
      : byPolicy || criticObjects || contradictsUser || criticFailed || warnings.length > 0;

    return {
      ...base,
      final: lines.join("\n"),
      contradictsUser,
      ...(criticObjects ? { dissent: crit.strongestCounterArgument } : {}),
      needsUserApproval,
      status: needsUserApproval ? "proposed" : "approved",
      ...(needsUserApproval ? {} : { decidedBy: "council" as const }),
    };
  }

  const service: DecisionCouncilService = {
    async deliberate(input: ProposalInput) {
      const parsed = Proposal.safeParse({ ...input, id: newId("prp"), createdAt: nowIso(clock) });
      if (!parsed.success) {
        throw invalid(parsed.error.issues.map((i) => `${i.path.join(".") || "proposal"}: ${i.message}`).join("; "));
      }
      const proposal = parsed.data;
      checkProposal(proposal);
      const agent = deps.agents.get(proposal.agentId);
      const locale: Locale = deps.locale?.() ?? "nl";
      const meta = { agentId: proposal.agentId, taskId: proposal.taskId };
      deps.events.publish({ type: "decision.proposed", ...meta, data: proposal });

      const warnings: string[] = [];
      let crit: Critique;
      let criticFailed = false;
      if (!hasData([...proposal.evidence, ...proposal.options.flatMap((o) => o.evidence)])) {
        crit = Critique.parse({
          proposalId: proposal.id,
          criticModel: EVIDENCE_GATE_MODEL,
          strongestCounterArgument: t(locale, "gate.noData"),
          missingData: proposal.dataGaps.length ? proposal.dataGaps : [t(locale, "gate.missingEvidence")],
          necessity: "questionable",
          verdict: "needs-data",
          createdAt: nowIso(clock),
        });
      } else {
        const res = await critique(proposal, agent, locale, warnings);
        crit = res.critique;
        criticFailed = res.failed;
      }
      deps.events.publish({ type: "decision.critiqued", ...meta, data: crit });

      const decision = decide(proposal, crit, criticFailed, agent, locale, warnings);
      const record: DecisionRecord = { proposal, critique: crit, decision };
      insert(record, !decision.needsUserApproval);
      if (!decision.needsUserApproval) return record;

      // Saved before requesting; decision.decided goes out once it carries the approvalId. A standing grant may
      // resolve the approval before request() returns: the event handler leaves that case to the code below.
      const approval = deps.approvals.request({
        agentId: proposal.agentId,
        ...(proposal.taskId ? { taskId: proposal.taskId } : {}),
        kind: "decision",
        title: t(locale, decision.contradictsUser ? "approval.titleContradicts" : "approval.title", { question: proposal.question }),
        explanation: [decision.final, decision.dissent ? t(locale, "approval.dissent", { dissent: decision.dissent }) : "", ...warnings]
          .filter(Boolean)
          .join("\n"),
        payload: { decisionId: decision.id },
        ...(criticFailed ? {} : { critic: { necessity: crit.necessity, reason: crit.strongestCounterArgument } }),
      });
      const current = get(decision.id) ?? record;
      current.decision = { ...current.decision, approvalId: approval.id };
      update(current, true);
      if (approval.status !== "pending") {
        settle(decision.id, approval.status === "approved", approval.decidedVia === "policy" || approval.status === "expired" ? "council" : "user");
      }
      return get(decision.id) ?? current;
    },

    list(filter) {
      return select(filter?.status ? [filter.status] : [], filter?.limit).map((r) => r.decision);
    },

    records(filter) {
      return select(filter?.status ?? [], filter?.limit);
    },

    get,

    markExecuted(decisionId) {
      const record = get(decisionId);
      if (!record) throw new ServiceError("decision-not-found", 404, `decision ${decisionId} not found`);
      if (record.decision.status === "executed") return record.decision;
      if (record.decision.status !== "approved") {
        throw new ServiceError("decision-not-approved", 409, `decision ${decisionId} is ${record.decision.status}; only approved decisions can be executed`);
      }
      record.decision = { ...record.decision, status: "executed" };
      update(record, true);
      return record.decision;
    },

    close() {
      unsubscribe();
    },
  };

  const unsubscribe = deps.events.subscribe(
    (e) => {
      if (e.type !== "approval.resolved") return;
      const id = e.data.payload["decisionId"];
      if (typeof id !== "string") return;
      const record = get(id);
      if (!record || record.decision.approvalId !== e.data.id) return;
      const status = e.data.status;
      if (status !== "approved" && status !== "denied" && status !== "expired") return;
      settle(id, status === "approved", status === "expired" || e.data.decidedVia === "policy" ? "council" : "user");
    },
    (e: TeamBotEvent) => e.type === "approval.resolved" && e.data.kind === "decision",
  );

  return service;
}
