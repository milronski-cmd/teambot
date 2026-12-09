import { Link } from "@tanstack/react-router";
import { CheckCircle2, CircleDot, MessageCircleQuestion, MessageSquare, Moon } from "lucide-react";
import type { ReactNode } from "react";
import { useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { AgentAvatar, AgentStateLabel, EmptyState, ErrorState, KeyHint, LoadingRows, OutcomeBadge, PageHeader, Section, agentName } from "../components/common.tsx";
import { ApprovalItem } from "../components/approval.tsx";
import { Progress } from "../components/ui/progress.tsx";

function greetingKey(d: Date) {
  const h = d.getHours();
  return h < 6 ? "today.greetingNight" : h < 12 ? "today.greetingMorning" : h < 18 ? "today.greetingAfternoon" : "today.greetingEvening";
}

function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="rounded-xl border border-line bg-surface px-5 py-4">
      <p className="text-xs text-ink-3">{label}</p>
      <p className="tabular mt-1 text-2xl font-semibold tracking-[-0.01em] text-ink">{value}</p>
      {hint ? <p className="mt-0.5 text-xs text-ink-3">{hint}</p> : null}
    </div>
  );
}

export function TodayScreen() {
  const { t, fmt } = useI18n();
  const today = useApiQuery("today");
  const now = new Date();
  const d = today.data;
  const working = d?.agents.filter((a) => a.status.state === "working").length ?? 0;
  const progressValues = d?.goals.map((g) => g.progress).filter((p): p is number => p !== undefined) ?? [];
  const avgProgress = progressValues.length ? progressValues.reduce((a, b) => a + b, 0) / progressValues.length : undefined;
  const waitingCount = (d?.waitingForYou.length ?? 0) + (d?.questions.length ?? 0);

  return (
    <Page>
      <PageHeader
        title={t(greetingKey(now))}
        description={fmt.date(now.toISOString(), "long")}
        actions={
          <Link to="/chat" className="inline-flex h-9 items-center gap-2 rounded-lg border border-line bg-surface px-3.5 text-sm font-medium text-ink hover:bg-hover">
            <MessageSquare className="size-4 text-ink-3" aria-hidden="true" />
            {t("today.askChief")}
            <KeyHint>Ctrl K</KeyHint>
          </Link>
        }
      />
      {today.isError ? <ErrorState error={today.error} onRetry={() => void today.refetch()} /> : null}
      {today.isLoading ? <LoadingRows rows={4} /> : null}
      {d ? (
        <>
          <div className="mb-10 grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Stat label={t("today.statWaiting")} value={waitingCount} hint={waitingCount ? t("today.statWaitingHint") : t("today.statNothingWaiting")} />
            <Stat label={t("today.statWorking")} value={`${working}/${d.agents.length}`} hint={t("today.statWorkingHint")} />
            <Stat
              label={t("today.statCost")}
              value={fmt.money(d.costTodayUsd)}
              hint={
                d.usageToday?.tokens ? (
                  <>
                    {t("today.statCostHint")}
                    <span className="block">{t("today.statUsage", { tokens: fmt.number(d.usageToday.tokens), subscription: fmt.number(d.usageToday.subscriptionTokens), turns: fmt.number(d.usageToday.turns) })}</span>
                  </>
                ) : (
                  t("today.statCostHint")
                )
              }
            />
            <Stat label={t("today.statGoals")} value={avgProgress === undefined ? "—" : fmt.percent(avgProgress)} hint={t("today.statGoalsHint", { count: d.goals.length })} />
          </div>
          <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_340px]">
            <div className="min-w-0 space-y-10">
              <Section title={t("today.waiting")} id="today-waiting">
                {waitingCount === 0 ? (
                  <EmptyState icon={CheckCircle2} title={t("today.nothingWaiting")} body={t("today.nothingWaitingBody")} />
                ) : (
                  <div className="space-y-3">
                    {d.waitingForYou.map((a) => (
                      <ApprovalItem key={a.id} approval={a} compact />
                    ))}
                    {d.questions.map((q) => (
                      <Link
                        key={q.id}
                        to="/chat"
                        search={{ thread: q.threadId }}
                        className="flex items-start gap-3 rounded-xl border border-line bg-surface p-4 transition-colors hover:border-line-strong"
                      >
                        <MessageCircleQuestion className="mt-0.5 size-5 shrink-0 text-warning-text" aria-hidden="true" />
                        <span className="min-w-0 flex-1">
                          <span className="block text-xs text-ink-3">
                            {t("today.questionFrom", { name: agentName(d.agents, q.agentId) })} · {fmt.relative(q.at)}
                          </span>
                          <span className="mt-0.5 block text-sm text-ink">{q.text}</span>
                        </span>
                        <span className="self-center text-[13px] text-accent-text">{t("today.answer")}</span>
                      </Link>
                    ))}
                  </div>
                )}
              </Section>

              <Section title={t("today.results")} id="today-results" action={<Link to="/runs" className="text-[13px] text-accent-text hover:underline">{t("common.all")}</Link>}>
                {d.recentResults.length === 0 ? (
                  <EmptyState title={t("today.noResults")} />
                ) : (
                  <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
                    {d.recentResults.map((task) => (
                      <li key={task.id}>
                        <Link to="/runs" search={{ task: task.id }} className="flex items-start gap-4 px-4 py-3.5 transition-colors hover:bg-hover">
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="text-sm font-medium text-ink">{task.title}</span>
                              {task.result ? <OutcomeBadge outcome={task.result.outcome} /> : null}
                            </span>
                            {task.result ? <span className="mt-0.5 block text-[13px] text-ink-2">{task.result.summary}</span> : null}
                          </span>
                          <span className="shrink-0 text-end text-xs text-ink-3">
                            <span className="block">{agentName(d.agents, task.ownerAgentId)}</span>
                            <time dateTime={task.updatedAt}>{fmt.relative(task.updatedAt)}</time>
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </Section>
            </div>

            <div className="min-w-0 space-y-10">
              <Section title={t("today.now")} id="today-now" action={<Link to="/team" className="text-[13px] text-accent-text hover:underline">{t("nav.team")}</Link>}>
                <ul className="space-y-1">
                  {d.agents.map(({ agent, status }) => (
                    <li key={agent.id}>
                      <Link to="/team" search={{ agent: agent.id }} className="flex items-start gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-hover">
                        <AgentAvatar agent={agent} />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center justify-between gap-2">
                            <span className="text-sm font-medium text-ink">{agent.name}</span>
                            <AgentStateLabel state={status.state} className="text-xs" />
                          </span>
                          <span className="block truncate text-xs text-ink-3">{status.detail ?? agent.role}</span>
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              </Section>

              <Section title={t("today.goals")} id="today-goals" action={<Link to="/goals" className="text-[13px] text-accent-text hover:underline">{t("common.all")}</Link>}>
                {d.goals.length === 0 ? (
                  <EmptyState icon={CircleDot} title={t("goals.empty")} />
                ) : (
                  <ul className="space-y-4">
                    {d.goals.map(({ goal, progress }) => (
                      <li key={goal.id}>
                        <div className="flex items-baseline justify-between gap-3">
                          <span className="min-w-0 truncate text-[13px] text-ink">{goal.title}</span>
                          <span className="tabular text-xs font-medium text-ink-2">{progress === undefined ? "—" : fmt.percent(progress)}</span>
                        </div>
                        {progress !== undefined ? <Progress value={progress} label={goal.title} className="mt-2" /> : null}
                      </li>
                    ))}
                  </ul>
                )}
              </Section>

              {d.quietLines.length ? (
                <Section title={t("today.quiet")} id="today-quiet">
                  <ul className="space-y-2">
                    {d.quietLines.map((line, i) => (
                      <li key={i} className="flex items-start gap-2 text-[13px] text-ink-3">
                        <Moon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                        {line}
                      </li>
                    ))}
                  </ul>
                </Section>
              ) : null}
            </div>
          </div>
        </>
      ) : null}
    </Page>
  );
}
