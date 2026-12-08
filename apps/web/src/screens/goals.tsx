import { ArrowDown, ArrowUp, CheckCircle2, Circle, Target } from "lucide-react";
import type { Goal, Kpi, KpiReading } from "@teambot/contracts";
import { useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { goalProgress, kpiProgress } from "../lib/kpi.ts";
import { AgentAvatar, EmptyState, ErrorState, LoadingRows, PageHeader, SourceLine, Sparkline } from "../components/common.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Progress } from "../components/ui/progress.tsx";

function KpiTile({ kpi, readings }: { kpi: Kpi; readings: KpiReading[] }) {
  const { t, fmt } = useI18n();
  const p = kpiProgress(kpi);
  const values = readings.filter((r) => r.kpiId === kpi.id).sort((a, b) => a.at.localeCompare(b.at)).map((r) => r.value);
  const delta = kpi.current !== undefined && kpi.baseline !== undefined ? kpi.current - kpi.baseline : undefined;
  const good = delta === undefined ? undefined : kpi.direction === "up" ? delta >= 0 : delta <= 0;
  const digits = Number.isInteger(kpi.target) && (kpi.current === undefined || Number.isInteger(kpi.current)) ? 0 : 1;
  return (
    <div className="rounded-lg border border-line p-4">
      <div className="flex items-start justify-between gap-3">
        <p className="text-[13px] text-ink-2">{kpi.name}</p>
        <Sparkline values={values} direction={kpi.direction} label={t("goals.trend", { name: kpi.name })} />
      </div>
      <p className="mt-1 flex items-baseline gap-1.5">
        <span className="tabular text-2xl font-semibold tracking-[-0.01em] text-ink">{kpi.current === undefined ? "—" : fmt.number(kpi.current, digits)}</span>
        <span className="tabular text-[13px] text-ink-3">
          / {fmt.number(kpi.target, digits)} {kpi.unit}
        </span>
      </p>
      {p !== undefined ? <Progress value={p} label={kpi.name} className="mt-3" tone={p >= 1 ? "success" : "accent"} /> : <p className="mt-3 text-xs text-ink-3">{t("goals.notMeasured")}</p>}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        {delta !== undefined ? (
          <span className={good ? "inline-flex items-center gap-1 text-xs text-success-text" : "inline-flex items-center gap-1 text-xs text-warning-text"}>
            {delta >= 0 ? <ArrowUp className="size-3" aria-hidden="true" /> : <ArrowDown className="size-3" aria-hidden="true" />}
            {t("goals.sinceBaseline", { delta: fmt.number(Math.abs(delta), digits), baseline: fmt.number(kpi.baseline!, digits) })}
          </span>
        ) : (
          <span />
        )}
        {kpi.direction === "down" ? <span className="text-xs text-ink-3">{t("goals.lowerIsBetter")}</span> : null}
      </div>
      {kpi.source ? <SourceLine source={kpi.source} className="mt-2" /> : null}
      <p className="mt-1 truncate font-mono text-[11px] text-ink-3" title={kpi.measure}>
        {kpi.measure}
      </p>
    </div>
  );
}

function GoalCard({ goal }: { goal: Goal }) {
  const { t, fmt } = useI18n();
  const agents = useApiQuery("listAgents");
  const readings = useApiQuery("goalReadings", { params: { id: goal.id } });
  const owner = agents.data?.find((x) => x.agent.id === goal.ownerAgentId)?.agent;
  const progress = goalProgress(goal);
  return (
    <article className="rounded-xl border border-line bg-surface p-5" aria-label={goal.title}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[15px] font-semibold text-ink">{goal.title}</h2>
            {goal.status !== "active" ? <Badge tone={goal.status === "achieved" ? "success" : "neutral"}>{t(`goalStatus.${goal.status}`)}</Badge> : null}
          </div>
          {goal.description ? <p className="mt-0.5 text-[13px] text-ink-3">{goal.description}</p> : null}
          {owner ? (
            <p className="mt-2 flex items-center gap-2 text-xs text-ink-3">
              <AgentAvatar agent={owner} size="sm" />
              {t("goals.owner", { name: owner.name })}
            </p>
          ) : null}
        </div>
        {progress !== undefined ? (
          <div className="w-40 text-end">
            <p className="tabular text-xl font-semibold text-ink">{fmt.percent(progress)}</p>
            <Progress value={progress} label={goal.title} className="mt-1.5" />
          </div>
        ) : null}
      </div>
      <div className="mt-5 grid gap-3 md:grid-cols-2">
        {goal.kpis.map((k) => (
          <KpiTile key={k.id} kpi={k} readings={readings.data ?? []} />
        ))}
      </div>
      {goal.milestones.length ? (
        <ul className="mt-5 space-y-1.5">
          {goal.milestones.map((m, i) => (
            <li key={i} className="flex items-center gap-2 text-[13px]">
              {m.done ? <CheckCircle2 className="size-4 text-success-text" aria-label={t("goals.done")} /> : <Circle className="size-4 text-ink-3" aria-label={t("goals.open")} />}
              <span className={m.done ? "text-ink-3 line-through" : "text-ink-2"}>{m.title}</span>
              {m.due ? <span className="text-xs text-ink-3">· {fmt.date(m.due)}</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}

export function GoalsScreen() {
  const { t } = useI18n();
  const goals = useApiQuery("listGoals");
  const list = [...(goals.data ?? [])].sort((a, b) => Number(b.status === "active") - Number(a.status === "active"));
  return (
    <Page>
      <PageHeader title={t("goals.title")} description={t("goals.description")} />
      {goals.isError ? <ErrorState error={goals.error} onRetry={() => void goals.refetch()} /> : null}
      {goals.isLoading ? <LoadingRows rows={3} /> : null}
      {goals.data && !list.length ? <EmptyState icon={Target} title={t("goals.empty")} body={t("goals.emptyBody")} /> : null}
      <div className="space-y-5">
        {list.map((g) => (
          <GoalCard key={g.id} goal={g} />
        ))}
      </div>
    </Page>
  );
}
