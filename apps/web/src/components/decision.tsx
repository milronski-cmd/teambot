import { useId, useState } from "react";
import { ChevronDown, CircleSlash, MessageSquareWarning, Minus, Plus, Scale, TriangleAlert } from "lucide-react";
import type { Critique, Decision, DecisionRecord } from "@teambot/contracts";
import { useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { cn } from "../lib/cn.ts";
import { AgentAvatar, EvidenceList } from "./common.tsx";
import { ApprovalItem } from "./approval.tsx";
import { Badge, type BadgeTone } from "./ui/badge.tsx";
import { Progress } from "./ui/progress.tsx";

export type DecisionBundle = DecisionRecord;

export function ContradictsBadge() {
  const { t } = useI18n();
  return (
    <Badge tone="warning" className="ring-1 ring-warning/40">
      <MessageSquareWarning aria-hidden="true" />
      {t("decision.contradicts")}
    </Badge>
  );
}

const VERDICT_TONE: Record<Critique["verdict"], BadgeTone> = { agree: "success", disagree: "danger", "needs-data": "warning" };
const NECESSITY_TONE: Record<Critique["necessity"], BadgeTone> = { needed: "neutral", questionable: "warning", "not-needed": "accent" };
const STATUS_TONE: Record<Decision["status"], BadgeTone> = { proposed: "warning", "needs-data": "warning", approved: "success", rejected: "neutral", executed: "success" };

/** Proposal + critic + data, with the contradiction made visible. */
export function DecisionCard({ item, defaultOpen = false, compact = false }: { item: DecisionBundle; defaultOpen?: boolean; compact?: boolean }) {
  const { t, fmt } = useI18n();
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  const { decision, proposal, critique } = item;
  const agents = useApiQuery("listAgents");
  const approvals = useApiQuery("approvals", undefined, { enabled: decision.needsUserApproval && decision.status === "proposed" });
  const agent = agents.data?.find((x) => x.agent.id === proposal.agentId)?.agent;
  // decision.approvalId links the decision to its approval; older records only carry payload.decisionId.
  const approval = approvals.data?.find((a) => a.status === "pending" && (a.id === decision.approvalId || a.payload.decisionId === decision.id));

  return (
    <article className="rounded-xl border border-line bg-surface" aria-label={proposal.question}>
      <div className="flex items-start gap-3 p-5">
        {agent ? <AgentAvatar agent={agent} /> : <Scale className="mt-1 size-5 text-ink-3" aria-hidden="true" />}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            {decision.contradictsUser ? <ContradictsBadge /> : null}
            <Badge tone={STATUS_TONE[decision.status]}>{t(`decisionStatus.${decision.status}`)}</Badge>
            <Badge tone="outline">{t(`decisionKind.${proposal.kind}`)}</Badge>
          </div>
          <h3 className="mt-2 text-[15px] font-semibold leading-snug text-ink">{proposal.question}</h3>
          {proposal.userIdea ? (
            <p className="mt-2 text-[13px] text-ink-3">
              <span className="font-medium text-ink-2">{t("decision.yourIdea")}</span> {proposal.userIdea}
            </p>
          ) : null}
          <p className="mt-1 text-sm leading-relaxed text-ink">
            <span className="font-medium">{t("decision.advice")}</span> {proposal.recommendation}
          </p>
          {decision.status === "needs-data" ? <p className="mt-2 text-[13px] text-warning-text">{t("decision.needsDataHint")}</p> : null}
          {decision.warnings.length ? (
            <ul className="mt-2 space-y-1" aria-label={t("decision.warnings")}>
              {decision.warnings.map((w, i) => (
                <li key={i} className="flex gap-2 text-[13px] text-warning-text">
                  <TriangleAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                  {w}
                </li>
              ))}
            </ul>
          ) : null}
          <div className="mt-3 flex max-w-sm items-center gap-3">
            <span className="shrink-0 text-xs text-ink-3">{t("decision.confidence")}</span>
            <Progress value={proposal.confidence} label={t("decision.confidence")} />
            <span className="tabular text-xs font-medium text-ink-2">{fmt.percent(proposal.confidence)}</span>
          </div>
        </div>
        {!compact ? (
          <button
            type="button"
            onClick={() => setOpen((v) => !v)}
            aria-expanded={open}
            aria-controls={bodyId}
            className="flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-[13px] text-ink-3 hover:bg-hover hover:text-ink"
          >
            {open ? t("common.less") : t("decision.details")}
            <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} aria-hidden="true" />
          </button>
        ) : null}
      </div>

      {open && !compact ? (
        <div id={bodyId} className="space-y-6 border-t border-line px-5 py-5">
          <div>
            <h4 className="mb-3 text-[13px] font-semibold text-ink-2">{t("decision.options")}</h4>
            <div className="grid gap-3 lg:grid-cols-2">
              {proposal.options.map((o, i) => (
                <div key={i} className={cn("rounded-lg border p-4", proposal.recommendedOptionIndex === i ? "border-accent" : "border-line")}>
                  <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-ink">
                    {o.title}
                    {proposal.recommendedOptionIndex === i ? <Badge tone="accent">{t("decision.recommended")}</Badge> : null}
                    {o.isUserIdea ? <Badge tone="outline">{t("decision.yourOption")}</Badge> : null}
                  </p>
                  <p className="mt-0.5 text-[13px] text-ink-2">{o.description}</p>
                  <ul className="mt-3 space-y-1">
                    {o.pros.map((p, j) => (
                      <li key={`p${j}`} className="flex gap-2 text-[13px] text-ink-2">
                        <Plus className="mt-0.5 size-3.5 shrink-0 text-success-text" aria-label={t("decision.pro")} />
                        {p}
                      </li>
                    ))}
                    {o.cons.map((c, j) => (
                      <li key={`c${j}`} className="flex gap-2 text-[13px] text-ink-2">
                        <Minus className="mt-0.5 size-3.5 shrink-0 text-danger-text" aria-label={t("decision.con")} />
                        {c}
                      </li>
                    ))}
                  </ul>
                  <EvidenceList evidence={o.evidence} className="mt-3" />
                </div>
              ))}
              <div className={cn("rounded-lg border p-4", proposal.doNothing.isBest ? "border-accent bg-accent-soft" : "border-dashed border-line")}>
                <p className="flex items-center gap-2 text-sm font-semibold text-ink">
                  <CircleSlash className="size-4 text-ink-3" aria-hidden="true" />
                  {t("decision.doNothing")}
                  {proposal.doNothing.isBest ? <Badge tone="accent">{t("decision.doNothingBest")}</Badge> : null}
                </p>
                <p className="mt-1 text-[13px] text-ink-2">{proposal.doNothing.assessment}</p>
              </div>
            </div>
          </div>

          <div className="rounded-lg bg-sunken p-4">
            <div className="flex flex-wrap items-center gap-2">
              <h4 className="text-[13px] font-semibold text-ink-2">{t("decision.critic")}</h4>
              <span className="font-mono text-xs text-ink-3">{critique.criticModel}</span>
              <Badge tone={VERDICT_TONE[critique.verdict]}>{t(`criticVerdict.${critique.verdict}`)}</Badge>
              <Badge tone={NECESSITY_TONE[critique.necessity]}>{t(`necessity.${critique.necessity}`)}</Badge>
            </div>
            <blockquote className="mt-3 border-s-2 border-line-strong ps-3 text-sm leading-relaxed text-ink">{critique.strongestCounterArgument}</blockquote>
            {critique.flawedPremises.length ? (
              <div className="mt-3">
                <p className="text-xs font-medium text-ink-3">{t("decision.flawedPremises")}</p>
                <ul className="mt-1 list-disc space-y-0.5 ps-5 text-[13px] text-ink-2">
                  {critique.flawedPremises.map((p, i) => <li key={i}>{p}</li>)}
                </ul>
              </div>
            ) : null}
            {critique.notes ? <p className="mt-3 text-[13px] text-ink-2">{critique.notes}</p> : null}
          </div>

          <div className="grid gap-5 md:grid-cols-2">
            {proposal.evidence.length ? (
              <div>
                <h4 className="mb-2 text-[13px] font-semibold text-ink-2">{t("decision.evidence")}</h4>
                <EvidenceList evidence={proposal.evidence} />
              </div>
            ) : null}
            {[...proposal.dataGaps, ...critique.missingData].length || proposal.assumptions.length ? (
              <div className="space-y-3">
                {[...proposal.dataGaps, ...critique.missingData].length ? (
                  <div>
                    <h4 className="mb-1 text-[13px] font-semibold text-ink-2">{t("decision.dataGaps")}</h4>
                    <ul className="list-disc space-y-0.5 ps-5 text-[13px] text-ink-2">
                      {[...proposal.dataGaps, ...critique.missingData].map((g, i) => <li key={i}>{g}</li>)}
                    </ul>
                  </div>
                ) : null}
                {proposal.assumptions.length ? (
                  <div>
                    <h4 className="mb-1 text-[13px] font-semibold text-ink-2">{t("decision.assumptions")}</h4>
                    <ul className="list-disc space-y-0.5 ps-5 text-[13px] text-ink-2">
                      {proposal.assumptions.map((g, i) => <li key={i}>{g}</li>)}
                    </ul>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="border-t border-line pt-4">
            <h4 className="text-[13px] font-semibold text-ink-2">{t("decision.final")}</h4>
            <p className="mt-1 text-sm text-ink">{decision.final}</p>
            {decision.dissent ? <p className="mt-1 text-[13px] text-ink-3">{t("decision.dissent", { text: decision.dissent })}</p> : null}
            {decision.decidedBy ? <p className="mt-1 text-xs text-ink-3">{t(`decidedBy.${decision.decidedBy}`)} · {fmt.relative(decision.createdAt)}</p> : null}
          </div>
          {approval ? <ApprovalItem approval={approval} /> : null}
        </div>
      ) : null}
    </article>
  );
}
