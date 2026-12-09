import { useState } from "react";
import { Gavel, History } from "lucide-react";
import { ChangeRejection, type ChangeLedgerStats, type ChangeRecord } from "@teambot/contracts";
import { useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { resourceLabel } from "../lib/step-log.ts";
import { Page } from "../app/shell.tsx";
import { AgentAvatar, EmptyState, ErrorState, EvidenceList, LoadingRows, PageHeader } from "../components/common.tsx";
import { DecisionCard } from "../components/decision.tsx";
import { Badge, type BadgeTone } from "../components/ui/badge.tsx";
import { NativeSelect } from "../components/ui/input.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs.tsx";

const CHANGE_TONE: Record<ChangeRecord["status"], BadgeTone> = { proposed: "warning", rejected: "neutral", applied: "accent", measuring: "accent", kept: "success", reverted: "danger" };
const VERDICT_TONE: Record<NonNullable<ChangeRecord["verdict"]>, BadgeTone> = { improved: "success", "no-effect": "neutral", worse: "danger", inconclusive: "warning" };

function ChangeItem({ c }: { c: ChangeRecord }) {
  const { t, fmt } = useI18n();
  const agents = useApiQuery("listAgents");
  const agent = agents.data?.find((x) => x.agent.id === c.agentId)?.agent;
  return (
    <article className="rounded-xl border border-line bg-surface p-4 shadow-raised">
      <div className="flex items-start gap-3">
        {agent ? <AgentAvatar agent={agent} /> : null}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={CHANGE_TONE[c.status]}>{t(`changeStatus.${c.status}`)}</Badge>
            {c.verdict ? <Badge tone={VERDICT_TONE[c.verdict]}>{t(`changeVerdict.${c.verdict}`)}</Badge> : null}
            <Badge tone="outline">{t(`changeKind.${c.kind}`)}</Badge>
            {c.rejectionCode ? <Badge tone="neutral">{t(`changeRejection.${c.rejectionCode}`)}</Badge> : null}
            {c.necessity && c.necessity !== "needed" ? <Badge tone="warning">{t(`necessity.${c.necessity}`)}</Badge> : null}
            <span className="truncate text-xs text-ink-3" title={c.resource}>{resourceLabel(c.resource)}</span>
          </div>
          <p className="mt-2 text-base text-ink">{c.problem}</p>
          <dl className="mt-2 grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2">
            <div>
              <dt className="inline text-ink-3">{t("changes.expected")}: </dt>
              <dd className="inline text-ink-2">{c.expectedEffect}</dd>
            </div>
            <div>
              <dt className="inline text-ink-3">{t("changes.metric")}: </dt>
              <dd className="inline font-mono text-xs text-ink-2">{c.metric}</dd>
            </div>
            {c.baseline !== undefined ? (
              <div>
                <dt className="inline text-ink-3">{t("changes.measured")}: </dt>
                <dd className="tabular inline text-ink-2">
                  {fmt.metric(c.baseline)} → {c.result === undefined ? "…" : fmt.metric(c.result)}
                </dd>
              </div>
            ) : null}
            {c.measureAt ? (
              <div>
                <dt className="inline text-ink-3">{t("changes.measureAt")}: </dt>
                <dd className="inline text-ink-2">{fmt.date(c.measureAt)}</dd>
              </div>
            ) : null}
            {c.cooldownUntil ? (
              <div>
                <dt className="inline text-ink-3">{t("changes.cooldown")}: </dt>
                <dd className="inline text-ink-2">{fmt.date(c.cooldownUntil)}</dd>
              </div>
            ) : null}
          </dl>
          {c.rejectionReason ? <p className="mt-2 rounded-lg bg-sunken px-3 py-2 text-sm text-ink-2">{t("changes.rejected", { reason: c.rejectionReason })}</p> : null}
          {c.lesson ? <p className="mt-2 rounded-lg bg-accent-soft px-3 py-2 text-sm text-ink">{t("changes.lesson", { lesson: c.lesson })}</p> : null}
          <details className="mt-2">
            <summary className="cursor-pointer text-xs text-ink-3 hover:text-ink-2">{t("changes.evidenceAndRollback")}</summary>
            <EvidenceList evidence={c.evidence} className="mt-2" />
            <p className="mt-2 text-sm text-ink-2">{t("changes.rollback", { plan: c.rollbackPlan })}</p>
          </details>
        </div>
      </div>
    </article>
  );
}

const DAY_MS = 24 * 3600 * 1000;

/** The anti-busy numbers: how often agents wanted to change something that did not need changing. */
function ChangeStatsPanel() {
  const { t, fmt } = useI18n();
  const [days, setDays] = useState(30);
  const [since] = useState(() => Date.now());
  const stats = useApiQuery("changeStats", { query: days ? { since: new Date(since - days * DAY_MS).toISOString() } : {} });
  const s: ChangeLedgerStats | undefined = stats.data;
  return (
    <section className="mb-6 rounded-xl border border-line bg-surface p-4" aria-labelledby="change-stats">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <h2 id="change-stats" className="text-sm font-semibold text-ink-2">{t("changes.statsTitle")}</h2>
        <NativeSelect value={String(days)} onChange={(e) => setDays(Number(e.target.value))} aria-label={t("changes.period")} className="w-auto">
          <option value="30">{t("changes.last30")}</option>
          <option value="90">{t("changes.last90")}</option>
          <option value="0">{t("changes.allTime")}</option>
        </NativeSelect>
      </div>
      {stats.isError ? <ErrorState error={stats.error} onRetry={() => void stats.refetch()} /> : null}
      {s ? (
        <>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-5">
            <div>
              <dt className="text-xs text-ink-3">{t("changes.busyRate")}</dt>
              <dd className="tabular text-xl font-semibold text-ink">{s.busyRate === null ? "—" : fmt.percent(s.busyRate)}</dd>
            </div>
            {(["proposed", "rejected", "applied", "kept"] as const).map((k) => (
              <div key={k}>
                <dt className="text-xs text-ink-3">{t(`changes.stat_${k}`)}</dt>
                <dd className="tabular text-xl font-semibold text-ink">{s[k]}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-3 text-xs text-ink-3">{t("changes.busyHelp")}</p>
          {s.rejected ? (
            <ul className="mt-2 flex flex-wrap gap-2 text-xs text-ink-2">
              {ChangeRejection.options.filter((c) => s.rejectedBy[c]).map((c) => (
                <li key={c} className="rounded-full bg-sunken px-2.5 py-0.5">
                  {t(`changeRejection.${c}`)}: {s.rejectedBy[c]}
                </li>
              ))}
              {s.reverted ? <li className="rounded-full bg-sunken px-2.5 py-0.5">{t("changes.stat_reverted")}: {s.reverted}</li> : null}
            </ul>
          ) : null}
        </>
      ) : stats.isLoading ? (
        <LoadingRows rows={1} />
      ) : null}
    </section>
  );
}

export function DecisionsScreen() {
  const { t } = useI18n();
  const decisions = useApiQuery("decisions");
  const changes = useApiQuery("changes");
  const sorted = [...(decisions.data ?? [])].sort((a, b) => {
    const open = Number(b.decision.status === "proposed") - Number(a.decision.status === "proposed");
    return open || b.decision.createdAt.localeCompare(a.decision.createdAt);
  });
  const sortedChanges = [...(changes.data ?? [])].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return (
    <Page>
      <PageHeader title={t("decisions.title")} description={t("decisions.description")} />
      <Tabs defaultValue="decisions">
        <TabsList>
          <TabsTrigger value="decisions">
            <Gavel aria-hidden="true" />
            {t("decisions.tabDecisions")}
          </TabsTrigger>
          <TabsTrigger value="changes">
            <History aria-hidden="true" />
            {t("decisions.tabChanges")}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="decisions">
          {decisions.isError ? <ErrorState error={decisions.error} onRetry={() => void decisions.refetch()} /> : null}
          {decisions.isLoading ? <LoadingRows rows={3} /> : null}
          {decisions.data && !sorted.length ? <EmptyState icon={Gavel} title={t("decisions.empty")} /> : null}
          <div className="space-y-4">
            {sorted.map((d, i) => (
              <DecisionCard key={d.decision.id} item={d} defaultOpen={i === 0} />
            ))}
          </div>
        </TabsContent>
        <TabsContent value="changes">
          <p className="mb-4 max-w-2xl text-sm text-ink-3">{t("changes.intro")}</p>
          <ChangeStatsPanel />
          {changes.isError ? <ErrorState error={changes.error} onRetry={() => void changes.refetch()} /> : null}
          {changes.isLoading ? <LoadingRows rows={3} /> : null}
          {changes.data && !sortedChanges.length ? <EmptyState icon={History} title={t("changes.empty")} /> : null}
          <div className="space-y-3">
            {sortedChanges.map((c) => (
              <ChangeItem key={c.id} c={c} />
            ))}
          </div>
        </TabsContent>
      </Tabs>
    </Page>
  );
}
