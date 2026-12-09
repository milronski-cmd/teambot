import { useState } from "react";
import { CheckCircle2, CircleSlash, Play, TriangleAlert } from "lucide-react";
import type { EvalMetric } from "@teambot/contracts";
import { useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { cn } from "../lib/cn.ts";
import { useHalted, useResumeAll } from "../app/kill-switch.tsx";
import { EmptyState, ErrorState, LoadingRows, Section, agentName } from "../components/common.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";

/** Integrity of the audit log as the server computes it (GET /audit/verify recomputes every hash). */
function AuditCheck() {
  const { t } = useI18n();
  const verify = useApiQuery("auditVerify");
  if (verify.isLoading) return <LoadingRows rows={1} />;
  if (verify.isError) return <ErrorState error={verify.error} onRetry={() => void verify.refetch()} />;
  const ok = verify.data!.ok;
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p className={cn("flex items-center gap-2 text-base", ok ? "text-success-text" : "text-danger-text")} role="status">
        {ok ? <CheckCircle2 className="size-4" aria-hidden="true" /> : <TriangleAlert className="size-4" aria-hidden="true" />}
        {ok ? t("security.chainOk") : t("security.chainBroken", { seq: verify.data!.brokenAt ?? "?" })}
      </p>
      <Button size="sm" variant="ghost" onClick={() => void verify.refetch()} disabled={verify.isFetching}>
        {t("security.verifyAgain")}
      </Button>
    </div>
  );
}

/** Resume after the kill switch: always offered here, also when another device pressed it. */
function ResumePanel() {
  const { t } = useI18n();
  const halted = useHalted();
  const resume = useResumeAll();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-surface p-4">
      <div>
        <p className="text-base font-medium text-ink">{t("security.resumeTitle")}</p>
        <p className="text-xs text-ink-3">{halted ? t("security.resumeHalted") : t("security.resumeHelp")}</p>
      </div>
      <Button size="sm" onClick={() => resume.mutate({})} disabled={resume.isPending}>
        <Play aria-hidden="true" />
        {t("killSwitch.resume")}
      </Button>
    </div>
  );
}

const AUDIT_PAGE = 100;

export function SecurityTab() {
  const { t, fmt } = useI18n();
  const audit = useApiQuery("audit");
  const agents = useApiQuery("listAgents");
  const actor = (a: string) => (a === "user" ? t("security.actorYou") : a.startsWith("agent:") ? agentName(agents.data, a.slice(6)) : a);
  const [shown, setShown] = useState(AUDIT_PAGE);
  const rows = [...(audit.data ?? [])].reverse();
  const rest = rows.length - shown;
  return (
    <div className="space-y-6">
      <ResumePanel />
      <p className="max-w-2xl text-sm text-ink-3">{t("security.intro")}</p>
      <AuditCheck />
      {audit.isLoading ? <LoadingRows rows={4} /> : null}
      {audit.isError ? <ErrorState error={audit.error} onRetry={() => void audit.refetch()} /> : null}
      <div className="overflow-x-auto rounded-xl border border-line bg-surface shadow-raised">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-line text-ink-3">
              <th scope="col" className="px-4 py-2 text-start font-medium">#</th>
              <th scope="col" className="px-4 py-2 text-start font-medium">{t("security.when")}</th>
              <th scope="col" className="px-4 py-2 text-start font-medium">{t("security.actor")}</th>
              <th scope="col" className="px-4 py-2 text-start font-medium">{t("security.action")}</th>
              <th scope="col" className="px-4 py-2 text-start font-medium">{t("security.hash")}</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, shown).map((e) => (
              <tr key={e.seq} className="border-b border-line last:border-0">
                <td className="tabular px-4 py-2 text-ink-3">{e.seq}</td>
                <td className="px-4 py-2 text-ink-2">{fmt.dateTime(e.at)}</td>
                <td className="px-4 py-2 text-ink" title={e.actor}>{actor(e.actor)}</td>
                <td className="px-4 py-2 text-ink-2">
                  <span className="font-mono text-xs">{e.action}</span>
                  {e.subject ? <span className="text-ink-3"> · {e.subject}</span> : null}
                </td>
                <td className="px-4 py-2 font-mono text-2xs text-ink-3" title={e.hash}>{e.hash.slice(0, 12)}…</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {rest > 0 ? (
        <Button size="sm" onClick={() => setShown((n) => n + AUDIT_PAGE)}>
          {t("security.showMore", { count: Math.min(rest, AUDIT_PAGE), rest })}
        </Button>
      ) : null}
    </div>
  );
}

function threshold(m: EvalMetric): string {
  if (!m.threshold) return "";
  const parts = [];
  if (m.threshold.min !== undefined) parts.push(`≥ ${m.threshold.min}`);
  if (m.threshold.max !== undefined) parts.push(`≤ ${m.threshold.max}`);
  return parts.join(" · ");
}

/** The latest eval report: does TeamBot still contradict, load its skills and choose "do nothing" when it should? */
export function QualityTab() {
  const { t, fmt } = useI18n();
  const evals = useApiQuery("evalsLatest");
  if (evals.isLoading) return <LoadingRows rows={4} />;
  if (evals.isError) return <ErrorState error={evals.error} onRetry={() => void evals.refetch()} />;
  const r = evals.data;
  if (!r) return <EmptyState icon={CircleSlash} title={t("quality.empty")} body={t("quality.emptyBody")} />;
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-3">
        <Badge tone={r.pass ? "success" : "danger"}>{r.pass ? t("quality.pass") : t("quality.fail")}</Badge>
        <span className="text-sm text-ink-2">
          {t("quality.summary", { passed: r.summary.passed, total: r.summary.total, failed: r.summary.failed + r.summary.errors })}
        </span>
        <span className="text-xs text-ink-3">
          {t(`quality.mode_${r.mode}`)} · {fmt.relative(r.finishedAt)}
        </span>
      </div>
      {r.regressions.length ? (
        <div className="rounded-xl border border-warning/40 bg-warning-soft p-4">
          <p className="text-sm font-semibold text-warning-text">{t("quality.regressions")}</p>
          <ul className="mt-1 list-disc ps-5 text-sm text-ink-2">{r.regressions.map((x, i) => <li key={i}>{x}</li>)}</ul>
        </div>
      ) : null}
      <Section title={t("quality.metrics")} id="metrics">
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-ink-3">
                <th scope="col" className="px-4 py-2 text-start font-medium">{t("quality.metric")}</th>
                <th scope="col" className="px-4 py-2 text-end font-medium">{t("quality.value")}</th>
                <th scope="col" className="px-4 py-2 text-end font-medium">{t("quality.threshold")}</th>
                <th scope="col" className="px-4 py-2 text-end font-medium">{t("quality.delta")}</th>
                <th scope="col" className="px-4 py-2 text-start font-medium">{t("quality.result")}</th>
              </tr>
            </thead>
            <tbody>
              {r.metrics.map((m) => (
                <tr key={m.name} className="border-b border-line last:border-0">
                  <td className="px-4 py-2">
                    <p className="font-mono text-xs text-ink">{m.name}</p>
                    <p className="text-xs text-ink-3">{m.description} · {t(m.direction === "up" ? "quality.higherBetter" : "quality.lowerBetter")}</p>
                  </td>
                  <td className="tabular px-4 py-2 text-end text-ink">{m.value === null ? "—" : fmt.number(m.value, 2)}</td>
                  <td className="tabular px-4 py-2 text-end text-ink-3">{threshold(m) || "—"}</td>
                  <td className={cn("tabular px-4 py-2 text-end", m.delta === undefined ? "text-ink-3" : (m.direction === "up" ? m.delta >= 0 : m.delta <= 0) ? "text-success-text" : "text-danger-text")}>
                    {m.delta === undefined ? "—" : `${m.delta > 0 ? "+" : ""}${fmt.number(m.delta, 2)}`}
                  </td>
                  <td className="px-4 py-2">
                    {m.pass === null ? <Badge tone="neutral">{t("quality.noData")}</Badge> : <Badge tone={m.pass ? "success" : "danger"}>{m.pass ? t("quality.pass") : t("quality.fail")}</Badge>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
    </div>
  );
}
