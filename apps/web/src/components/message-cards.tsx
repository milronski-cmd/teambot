import { z } from "zod";
import { Link } from "@tanstack/react-router";
import { Id, type Message } from "@teambot/contracts";
import { useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { ApprovalItem } from "./approval.tsx";
import { DecisionCard } from "./decision.tsx";
import { Progress } from "./ui/progress.tsx";
import { kpiProgress } from "../lib/kpi.ts";

// CONTRACT-PROPOSAL: Message.cards is { type: string; data: Record<string, unknown> }. The dashboard renders these
// card types; moving them into contracts/src/channel.ts as a discriminated union would let the engine produce them typed.
export const TableCardData = z.object({
  title: z.string().optional(),
  columns: z.array(z.string()),
  rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))),
});
export const ApprovalCardData = z.object({ approvalId: Id });
export const ProposalCardData = z.object({ decisionId: Id });
export const GoalCardData = z.object({ goalId: Id });

function TableCard({ data }: { data: z.infer<typeof TableCardData> }) {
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

export function MessageCards({ cards }: { cards: Message["cards"] }) {
  if (!cards.length) return null;
  return (
    <div className="mt-3 space-y-3">
      {cards.map((card, i) => {
        if (card.type === "table") {
          const p = TableCardData.safeParse(card.data);
          if (p.success) return <TableCard key={i} data={p.data} />;
        } else if (card.type === "approval") {
          const p = ApprovalCardData.safeParse(card.data);
          if (p.success) return <ApprovalCard key={i} approvalId={p.data.approvalId} />;
        } else if (card.type === "proposal") {
          const p = ProposalCardData.safeParse(card.data);
          if (p.success) return <ProposalCard key={i} decisionId={p.data.decisionId} />;
        } else if (card.type === "goal") {
          const p = GoalCardData.safeParse(card.data);
          if (p.success) return <GoalCard key={i} goalId={p.data.goalId} />;
        }
        return <GenericCard key={i} card={card} />;
      })}
    </div>
  );
}
