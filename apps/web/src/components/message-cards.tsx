import type { z } from "zod";
import { Link } from "@tanstack/react-router";
import { CardData, type ChangeRecord, type Message } from "@teambot/contracts";
import { useApiMutation, useApiQuery, useServices } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { ApprovalItem } from "./approval.tsx";
import { DecisionCard } from "./decision.tsx";
import { Progress } from "./ui/progress.tsx";
import { kpiProgress } from "../lib/kpi.ts";
import { Badge, type BadgeTone } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { OutcomeBadge } from "./common.tsx";
import { toast } from "./toaster.tsx";

function TableCard({ data }: { data: z.infer<typeof CardData.table> }) {
  return (
    <figure className="overflow-hidden rounded-xl border border-line">
      {data.title ? <figcaption className="border-b border-line bg-sunken px-4 py-2 text-[13px] font-semibold text-ink-2">{data.title}</figcaption> : null}
      <div className="overflow-x-auto">
        <table className="w-full text-[13px]">
          <thead>
            <tr>
              {data.columns.map((c, i) => (
                <th key={i} scope="col" className="border-b border-line px-4 py-2 text-start font-medium text-ink-3">
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row, i) => (
              <tr key={i} className="border-b border-line last:border-0">
                {row.map((cell, j) => (
                  <td key={j} className={j === 0 ? "px-4 py-2 text-ink" : "tabular px-4 py-2 text-ink-2"}>
                    {cell ?? "—"}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </figure>
  );
}

function ApprovalCard({ approvalId }: { approvalId: string }) {
  const { t } = useI18n();
  const approvals = useApiQuery("approvals");
  const a = approvals.data?.find((x) => x.id === approvalId);
  if (!a) return approvals.isLoading ? null : <p className="text-[13px] text-ink-3">{t("cards.approvalGone")}</p>;
  return <ApprovalItem approval={a} />;
}

function ProposalCard({ decisionId }: { decisionId: string }) {
  const { t } = useI18n();
  const decisions = useApiQuery("decisions");
  const d = decisions.data?.find((x) => x.decision.id === decisionId);
  if (!d) return decisions.isLoading ? null : <p className="text-[13px] text-ink-3">{t("cards.decisionGone")}</p>;
  return (
    <div className="space-y-2">
      <DecisionCard item={d} compact />
      <Link to="/decisions" className="inline-block text-[13px] text-accent-text hover:underline">
        {t("cards.openDecision")}
      </Link>
    </div>
  );
}

function GoalCard({ goalId }: { goalId: string }) {
  const { t, fmt } = useI18n();
  const goals = useApiQuery("listGoals");
  const g = goals.data?.find((x) => x.id === goalId);
  if (!g) return null;
  return (
    <div className="rounded-xl border border-line p-4">
      <p className="text-sm font-semibold text-ink">{g.title}</p>
      <div className="mt-3 space-y-3">
        {g.kpis.map((k) => {
          const p = kpiProgress(k);
          return (
            <div key={k.id}>
              <div className="flex justify-between text-[13px]">
                <span className="text-ink-2">{k.name}</span>
                <span className="tabular text-ink">
                  {k.current === undefined ? "—" : fmt.number(k.current, 1)} / {fmt.number(k.target, 1)} {k.unit}
                </span>
              </div>
              {p !== undefined ? <Progress value={p} label={k.name} className="mt-1.5" /> : <p className="text-xs text-ink-3">{t("goals.notMeasured")}</p>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const CHANGE_TONE: Record<ChangeRecord["status"], BadgeTone> = { proposed: "warning", rejected: "neutral", applied: "accent", measuring: "accent", kept: "success", reverted: "danger" };

/** A change from the ledger: what, why, the expected effect and (once measured) the verdict. */
export function ChangeCard({ changeId }: { changeId: string }) {
  const { t, fmt } = useI18n();
  const changes = useApiQuery("changes");
  const c = changes.data?.find((x) => x.id === changeId);
  if (!c) return changes.isLoading ? null : <p className="text-[13px] text-ink-3">{t("cards.changeGone")}</p>;
  return (
    <div className="rounded-xl border border-line p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={CHANGE_TONE[c.status]}>{t(`changeStatus.${c.status}`)}</Badge>
        {c.verdict ? <Badge tone="outline">{t(`changeVerdict.${c.verdict}`)}</Badge> : null}
        <span className="font-mono text-xs text-ink-3">{c.resource}</span>
      </div>
      <p className="mt-2 text-sm text-ink">{c.problem}</p>
      <p className="mt-1 text-[13px] text-ink-2">
        {t("changes.expected")}: {c.expectedEffect}
      </p>
      {c.baseline !== undefined && c.result !== undefined ? (
        <p className="tabular mt-1 text-[13px] text-ink-2">
          {fmt.number(c.baseline, 1)} → {fmt.number(c.result, 1)} ({c.metric})
        </p>
      ) : null}
      {c.rejectionReason ? <p className="mt-1 text-[13px] text-ink-3">{c.rejectionReason}</p> : null}
      <Link to="/decisions" className="mt-2 inline-block text-[13px] text-accent-text hover:underline">
        {t("cards.openChanges")}
      </Link>
    </div>
  );
}

function TaskResultCard({ data }: { data: z.infer<(typeof CardData)["task-result"]> }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center gap-2">
      <OutcomeBadge outcome={data.outcome} />
      <Link to="/runs" search={{ task: data.taskId }} className="text-[13px] text-accent-text hover:underline">
        {t("cards.openTask")}
      </Link>
    </div>
  );
}

/** The options of a task's question as quick answers, while the task still waits for one. */
function TaskQuestionCard({ data, threadId }: { data: z.infer<(typeof CardData)["task-question"]>; threadId?: string }) {
  const { t } = useI18n();
  const { replies } = useServices();
  const task = useApiQuery("getTask", { params: { id: data.taskId } });
  const answer = useApiMutation("chat", {
    invalidate: ["today", "messages", "listTasks"],
    onSuccess: (res) => replies.bindRun(res.run.id, res.threadId),
    onError: (err) => toast({ title: t("chat.sendFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const waiting = task.data?.task.status === "waiting-user";
  return (
    <div className="flex flex-wrap items-center gap-2">
      {waiting && threadId
        ? data.options?.map((o) => (
            <Button key={o} size="sm" onClick={() => answer.mutate({ body: { text: o, threadId } })} disabled={answer.isPending}>
              {o}
            </Button>
          ))
        : null}
      <Link to="/runs" search={{ task: data.taskId }} className="text-[13px] text-accent-text hover:underline">
        {t("cards.openTask")}
      </Link>
    </div>
  );
}

function GenericCard({ card }: { card: Message["cards"][number] }) {
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-xl border border-line p-4 text-[13px]">
      {Object.entries(card.data).map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-ink-3">{k}</dt>
          <dd className="break-words text-ink">{typeof v === "string" || typeof v === "number" ? v : JSON.stringify(v)}</dd>
        </div>
      ))}
    </dl>
  );
}

export function MessageCards({ cards, threadId }: { cards: Message["cards"]; threadId?: string }) {
  if (!cards.length) return null;
  return (
    <div className="mt-3 space-y-3">
      {cards.map((card, i) => {
        if (card.type === "table") {
          const p = CardData.table.safeParse(card.data);
          if (p.success) return <TableCard key={i} data={p.data} />;
        } else if (card.type === "approval") {
          const p = CardData.approval.safeParse(card.data);
          if (p.success) return <ApprovalCard key={i} approvalId={p.data.approvalId} />;
        } else if (card.type === "proposal") {
          const p = CardData.proposal.safeParse(card.data);
          if (p.success) return <ProposalCard key={i} decisionId={p.data.decisionId} />;
        } else if (card.type === "goal") {
          const p = CardData.goal.safeParse(card.data);
          if (p.success) return <GoalCard key={i} goalId={p.data.goalId} />;
        } else if (card.type === "change") {
          const p = CardData.change.safeParse(card.data);
          if (p.success) return <ChangeCard key={i} changeId={p.data.changeId} />;
        } else if (card.type === "task-result") {
          const p = CardData["task-result"].safeParse(card.data);
          if (p.success) return <TaskResultCard key={i} data={p.data} />;
        } else if (card.type === "task-question") {
          const p = CardData["task-question"].safeParse(card.data);
          if (p.success) return <TaskQuestionCard key={i} data={p.data} {...(threadId ? { threadId } : {})} />;
        }
        return <GenericCard key={i} card={card} />;
      })}
    </div>
  );
}
