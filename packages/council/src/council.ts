import {
  Critique,
  Proposal,
  newId,
  type AgentDefinition,
  type AgentRegistry,
  type ApprovalService,
  type AutonomyLevel,
  type Decision,
  type DecisionCouncil,
  type EventBus,
  type Evidence,
  type Locale,
  type ModelGateway,
  type ModelRef,
  type TeamBotEvent,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { z } from "zod";
import { criticCandidates, hasData, runCritic } from "./critic.ts";
import { t } from "./i18n.ts";
import { createPromptLoader } from "./prompts.ts";
import { migrate } from "./schema.ts";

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
  /** Looks up the proposing agent: its model (for provider independence), criticModel, autonomy and language. */
  agents: Pick<AgentRegistry, "get">;
  /** When present, decisions that need the user become a "decision" approval. */
  approvals?: Pick<ApprovalService, "request">;
  /** Extra critic candidates tried after agent.criticModel and before ModelGateway role "critic". */
  criticModels?: ModelRef[];
  decideAloneFrom?: DecideAloneFrom;
  /** Defaults to <repo>/prompts/council. */
  promptsDir?: string;
  now?: () => Date;
}

// CONTRACT-PROPOSAL: add `warnings: string[]` to Decision (e.g. "critic ran on the same provider") so every
// client can show them; until then they are stored here, appended to `final` and put in critique.notes.
export type CouncilDecision = Decision & { warnings: string[]; approvalId?: string };

export interface CouncilEntry {
  proposal: Proposal;
  critique: Critique;
  decision: CouncilDecision;
}

export interface DecisionCouncilService extends DecisionCouncil {
  deliberate(p: Omit<Proposal, "id" | "createdAt">): Promise<CouncilEntry>;
  list(filter?: { status?: Decision["status"] }): CouncilDecision[];
  /** Decision + proposal + critique, newest first (the shape of GET /decisions). */
  entries(filter?: { status?: Decision["status"] }): CouncilEntry[];
  get(decisionId: string): CouncilEntry | undefined;
  /** Records the user's (or a policy's) answer; also triggered by approval.resolved events. */
  resolve(decisionId: string, approve: boolean, by?: "user" | "council"): CouncilDecision;
  markExecuted(decisionId: string): CouncilDecision;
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

interface Row {
  id: string;
  proposal: string;
  critique: string;
  decision: string;
  warnings: string;
  approval_id: string | null;
}

function normalize(s: string): string {
  return s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Index of the option the text points at: the option title that appears earliest in it, or the text inside a title. */
export function optionIndexFor(options: readonly { title: string }[], text: string): number {
  const hay = normalize(text);
  let best = -1;
  let bestPos = Number.POSITIVE_INFINITY;
  options.forEach((o, i) => {
    const title = normalize(o.title);
    if (!title) return;
    const pos = hay.indexOf(title);
    if (pos >= 0 && (pos < bestPos || (pos === bestPos && title.length > normalize(options[best]?.title ?? "").length))) {
      best = i;
      bestPos = pos;
    }
  });
  if (best >= 0) return best;
  return hay ? options.findIndex((o) => normalize(o.title).includes(hay)) : -1;
}

function mentions(a: string, b: string): boolean {
  const x = normalize(a);
  const y = normalize(b);
  return x.length > 0 && y.length > 0 && (x.includes(y) || y.includes(x));
}

function formatEvidence(e: Evidence): string {
  const src = e.source.title ?? e.source.ref ?? e.source.kind;
  return `${e.claim}${e.value ? `: ${e.value}` : ""} (${src})`;
}

export function createDecisionCouncil(deps: DecisionCouncilDeps): DecisionCouncilService {
  migrate(deps.db);
  const clock = deps.now ?? (() => new Date());
  const prompt = createPromptLoader(deps.promptsDir);
  const thresholds = { ...DEFAULT_DECIDE_ALONE_FROM, ...deps.decideAloneFrom };

  const toEntry = (r: Row): CouncilEntry => ({
    proposal: JSON.parse(r.proposal) as Proposal,
    critique: JSON.parse(r.critique) as Critique,
    decision: {
      ...(JSON.parse(r.decision) as Decision),
      warnings: JSON.parse(r.warnings) as string[],
      ...(r.approval_id ? { approvalId: r.approval_id } : {}),
    },
  });

  const rows = (status?: Decision["status"]): Row[] =>
    status
      ? deps.db.all<Row>("SELECT * FROM council_decisions WHERE status = ? ORDER BY created_at DESC, rowid DESC", [status])
      : deps.db.all<Row>("SELECT * FROM council_decisions ORDER BY created_at DESC, rowid DESC");

  const get = (decisionId: string): CouncilEntry | undefined => {
    const r = deps.db.get<Row>("SELECT * FROM council_decisions WHERE id = ?", [decisionId]);
    return r ? toEntry(r) : undefined;
  };

  const plainDecision = (d: CouncilDecision): Decision => {
    const { warnings: _w, approvalId: _a, ...rest } = d;
    return rest;
  };

  const save = (entry: CouncilEntry, insert: boolean): void => {
    const { proposal, critique, decision } = entry;
    const now = clock().toISOString();
    if (insert) {
      deps.db.run(
        `INSERT INTO council_decisions (id, proposal_id, agent_id, task_id, status, approval_id, proposal, critique, decision, warnings, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          decision.id,
          proposal.id,
          proposal.agentId,
          proposal.taskId ?? null,
          decision.status,
          decision.approvalId ?? null,
          JSON.stringify(proposal),
          JSON.stringify(critique),
          JSON.stringify(plainDecision(decision)),
          JSON.stringify(decision.warnings),
          decision.createdAt,
          now,
        ],
      );
    } else {
      deps.db.run("UPDATE council_decisions SET status = ?, decision = ?, updated_at = ? WHERE id = ?", [
        decision.status,
        JSON.stringify(plainDecision(decision)),
        now,
        decision.id,
      ]);
    }
  };

  const publishDecision = (entry: CouncilEntry): void => {
    deps.events.publish({
      type: "decision.decided",
      agentId: entry.proposal.agentId,
      taskId: entry.proposal.taskId,
      data: plainDecision(entry.decision),
    });
  };

  async function critique(proposal: Proposal, agent: AgentDefinition | undefined, locale: Locale, warnings: string[]) {
    const now = clock().toISOString();
    const proposer = agent?.model.primary;
    if (!proposer) warnings.push(t(locale, "warn.proposerUnknown"));
    const candidates = await criticCandidates(deps.models, agent, deps.criticModels);
    const { id: _id, createdAt: _c, ...view } = proposal;
    const run =
      candidates.length === 0
        ? undefined
        : await runCritic({
            models: deps.models,
            candidates,
            proposer,
            schema: CriticOutput,
            jsonSchema: CRITIC_JSON_SCHEMA,
            system: prompt("critic.system", { language: t(locale, "prompt.language") }),
            user: prompt("critic.user", { today: now.slice(0, 10), proposal: JSON.stringify(view, null, 2) }),
            agentId: proposal.agentId,
          });
    if (run?.ok) {
      if (proposer && !run.independent) {
        warnings.push(t(locale, "warn.sameProvider", { critic: run.model, proposer }));
      }
      const notes = [run.value.notes, ...warnings].filter(Boolean).join("\n");
      return {
        failed: false,
        critique: Critique.parse({ ...run.value, notes, proposalId: proposal.id, criticModel: run.model, createdAt: now }),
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
  ): CouncilDecision {
    const createdAt = clock().toISOString();
    const base = { id: newId("dec"), proposalId: proposal.id, createdAt, warnings };
    const needsData = crit.verdict === "needs-data" && !criticFailed;

    if (needsData) {
      const missing = [...new Set([...crit.missingData, ...proposal.dataGaps])];
      return {
        ...base,
        final: [t(locale, "final.needsData", { missing: missing.join("; ") || "-" }), ...warnings].join("\n"),
        contradictsUser: false,
        needsUserApproval: false,
        status: "rejected",
        decidedBy: "council",
      };
    }

    const doNothing = proposal.doNothing.isBest;
    const recIdx = optionIndexFor(proposal.options, proposal.recommendation);
    const userIdea = proposal.userIdea?.trim();
    const userIdx = userIdea ? optionIndexFor(proposal.options, userIdea) : -1;
    const contradictsUser =
      !!userIdea && (doNothing || (recIdx >= 0 ? recIdx !== userIdx : !mentions(proposal.recommendation, userIdea)));
    const criticObjects = crit.verdict === "disagree" || (crit.necessity === "not-needed" && !doNothing);

    const evidence = [...proposal.evidence, ...proposal.options.flatMap((o) => o.evidence)];
    const seen = new Set<string>();
    const evidenceText = evidence
      .map(formatEvidence)
      .filter((s) => (seen.has(s) ? false : (seen.add(s), true)))
      .slice(0, 6);
    const alternatives = proposal.options.filter((_, i) => doNothing || i !== recIdx).map((o) => o.title);

    const lines = [
      doNothing
        ? t(locale, "final.doNothing", { assessment: proposal.doNothing.assessment })
        : t(locale, "final.recommend", { recommendation: proposal.recommendation }),
    ];
    if (contradictsUser) lines.push(t(locale, "final.contradictsUser", { userIdea }));
    if (evidenceText.length) lines.push(t(locale, "final.evidence", { items: evidenceText.join("; ") }));
    if (alternatives.length) lines.push(t(locale, "final.alternatives", { list: alternatives.join("; ") }));
    lines.push(...warnings);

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
    async deliberate(input) {
      const proposal = Proposal.parse({ ...input, id: newId("prp"), createdAt: clock().toISOString() });
      const agent = deps.agents.get(proposal.agentId);
      const locale: Locale = agent?.language ?? "nl";
      const meta = { agentId: proposal.agentId, taskId: proposal.taskId };
      deps.events.publish({ type: "decision.proposed", ...meta, data: proposal });

      const warnings: string[] = [];
      const allEvidence = [...proposal.evidence, ...proposal.options.flatMap((o) => o.evidence)];
      let crit: Critique;
      let criticFailed = false;
      if (!hasData(allEvidence)) {
        crit = Critique.parse({
          proposalId: proposal.id,
          criticModel: EVIDENCE_GATE_MODEL,
          strongestCounterArgument: t(locale, "gate.noData"),
          missingData: proposal.dataGaps.length ? proposal.dataGaps : [t(locale, "gate.missingEvidence")],
          necessity: "questionable",
          verdict: "needs-data",
          createdAt: clock().toISOString(),
        });
      } else {
        const res = await critique(proposal, agent, locale, warnings);
        crit = res.critique;
        criticFailed = res.failed;
      }
      deps.events.publish({ type: "decision.critiqued", ...meta, data: crit });

      const decision = decide(proposal, crit, criticFailed, agent, locale, warnings);
      const entry: CouncilEntry = { proposal, critique: crit, decision };
      save(entry, true);
      publishDecision(entry);
      for (const message of warnings) deps.events.publish({ type: "system", ...meta, data: { level: "warn", message } });
      if (!decision.needsUserApproval || !deps.approvals) return entry;

      // Saved and published before requesting: a standing grant may resolve the approval synchronously.
      const approval = deps.approvals.request({
        agentId: proposal.agentId,
        taskId: proposal.taskId,
        kind: "decision",
        title: t(locale, decision.contradictsUser ? "approval.titleContradicts" : "approval.title", {
          question: proposal.question,
        }),
        explanation: [decision.final, decision.dissent ? t(locale, "approval.dissent", { dissent: decision.dissent }) : ""]
          .filter(Boolean)
          .join("\n"),
        payload: { decisionId: decision.id, proposalId: proposal.id, kind: proposal.kind, contradictsUser: decision.contradictsUser },
      });
      deps.db.run("UPDATE council_decisions SET approval_id = ? WHERE id = ?", [approval.id, decision.id]);
      if (approval.status === "approved" || approval.status === "denied") {
        service.resolve(decision.id, approval.status === "approved", approval.decidedVia === "policy" ? "council" : "user");
      }
      return get(decision.id) ?? entry;
    },

    list(filter) {
      return rows(filter?.status).map((r) => toEntry(r).decision);
    },

    entries(filter) {
      return rows(filter?.status).map(toEntry);
    },

    get,

    resolve(decisionId, approve, by = "user") {
      const entry = get(decisionId);
      if (!entry) throw new Error(`decision ${decisionId} not found`);
      if (entry.decision.status !== "proposed") return entry.decision;
      entry.decision = { ...entry.decision, status: approve ? "approved" : "rejected", decidedBy: by };
      save(entry, false);
      publishDecision(entry);
      return entry.decision;
    },

    markExecuted(decisionId) {
      const entry = get(decisionId);
      if (!entry) throw new Error(`decision ${decisionId} not found`);
      if (entry.decision.status !== "approved") {
        throw new Error(`decision ${decisionId} is ${entry.decision.status}; only approved decisions can be executed`);
      }
      entry.decision = { ...entry.decision, status: "executed" };
      save(entry, false);
      publishDecision(entry);
      return entry.decision;
    },

    close() {
      unsubscribe();
    },
  };

  const unsubscribe = deps.events.subscribe(
    (e) => {
      if (e.type !== "approval.resolved") return;
      const id = e.data.payload["decisionId"];
      if (typeof id !== "string" || !get(id)) return;
      if (e.data.status !== "approved" && e.data.status !== "denied" && e.data.status !== "expired") return;
      const byCouncil = e.data.status === "expired" || e.data.decidedVia === "policy";
      service.resolve(id, e.data.status === "approved", byCouncil ? "council" : "user");
    },
    (e: TeamBotEvent) => e.type === "approval.resolved" && e.data.kind === "decision",
  );

  return service;
}
