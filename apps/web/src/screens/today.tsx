import { Link } from "@tanstack/react-router";
import { CheckCircle2, MessageCircleQuestion, MessageSquare, Moon, Target } from "lucide-react";
import type { AgentDefinition, AgentStatus, Evidence, TodaySummary } from "@teambot/contracts";
import { useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page, useCommandBar } from "../app/shell.tsx";
import { cn } from "../lib/cn.ts";
import { AgentAvatar, AgentStateLabel, EmptyState, ErrorState, KeyHint, LoadingRows, OutcomeBadge, PageHeader, Section, SectionLink, agentName } from "../components/common.tsx";
import { ApprovalItem } from "../components/approval.tsx";
import { Button } from "../components/ui/button.tsx";
import { Progress } from "../components/ui/progress.tsx";

function greetingKey(d: Date) {
  const h = d.getHours();
  return h < 6 ? "today.greetingNight" : h < 12 ? "today.greetingMorning" : h < 18 ? "today.greetingAfternoon" : "today.greetingEvening";
}

/** One quiet line under the greeting: what waits, who works, what it cost. */
function Summary({ d }: { d: TodaySummary }) {
  const { t, fmt } = useI18n();
  const waiting = d.waitingForYou.length + d.questions.length;
  const working = d.agents.filter((a) => a.status.state === "working").length;
  return (
    <ul className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-ink-2" aria-label={t("today.summary")}>
      <li className="flex items-center gap-1.5">
        <span aria-hidden="true" className={cn("size-2 rounded-full", waiting ? "bg-warning" : "bg-success")} />
        {waiting ? t("today.summaryWaiting", { count: waiting }) : t("today.summaryNothingWaiting")}
      </li>
      <li className="flex items-center gap-1.5">
        <span aria-hidden="true" className={cn("size-2 rounded-full", working ? "bg-accent animate-breathe" : "bg-field")} />
        {working ? t("today.summaryWorking", { count: working, total: d.agents.length }) : t("today.summaryNobodyWorking")}
      </li>
      <li className="tabular">{t("today.summaryCost", { cost: fmt.money(d.costTodayUsd) })}</li>
      {d.usageToday?.tokens ? (
        <li className="tabular">{t("today.summaryUsage", { tokens: fmt.number(d.usageToday.tokens), subscription: fmt.number(d.usageToday.subscriptionTokens), turns: fmt.number(d.usageToday.turns) })}</li>
      ) : null}
    </ul>
  );
}

function EvidenceLine({ e }: { e: Evidence }) {
  const { t } = useI18n();
  return (
    <li className="flex min-w-0 items-baseline gap-1.5 text-xs text-ink-3">
      <span className="truncate">{e.claim}</span>
      {e.value ? <span className="tabular shrink-0 font-semibold text-ink-2">{e.value}</span> : null}
      <span aria-hidden="true">·</span>
      <span className="shrink-0">{e.source.title ?? e.source.ref ?? t(`sourceKind.${e.source.kind}`)}</span>
    </li>
  );
}

function Waiting({ d }: { d: TodaySummary }) {
  const { t, fmt } = useI18n();
  const count = d.waitingForYou.length + d.questions.length;
  return (
    <Section title={t("today.waiting")} id="today-waiting" count={count} action={count ? <SectionLink to="/inbox">{t("today.toInbox")}</SectionLink> : null}>
      {count === 0 ? (
        <EmptyState compact icon={CheckCircle2} title={t("today.nothingWaiting")} body={t("today.nothingWaitingBody")} />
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
              className="flex items-start gap-3 rounded-xl border border-line bg-surface p-4 shadow-raised transition-colors hover:border-line-strong"
            >
              <MessageCircleQuestion className="mt-0.5 size-5 shrink-0 text-warning-text" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                <span className="block text-xs text-ink-3">
                  {t("today.questionFrom", { name: agentName(d.agents, q.agentId) })} · {fmt.relative(q.at)}
                </span>
                <span className="mt-0.5 line-clamp-2 block text-base text-ink">{q.text.split("\n")[0]}</span>
              </span>
              <span className="self-center text-sm font-medium text-accent-text">{t("today.answer")}</span>
            </Link>
          ))}
        </div>
      )}
    </Section>
  );
}

function Results({ d }: { d: TodaySummary }) {
  const { t, fmt } = useI18n();
  return (
    <Section title={t("today.results")} id="today-results" action={d.recentResults.length ? <SectionLink to="/runs">{t("today.allTasks")}</SectionLink> : null}>
      {d.recentResults.length === 0 ? (
        <EmptyState compact title={t("today.noResults")} body={t("today.noResultsBody")} />
      ) : (
        <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-surface shadow-raised">
          {d.recentResults.map((task) => (
            <li key={task.id}>
              <Link to="/runs" search={{ task: task.id }} className="block px-4 py-3.5 transition-colors hover:bg-hover">
                <span className="flex items-start justify-between gap-3">
                  <span className="min-w-0 text-base font-medium text-ink">{task.title}</span>
                  {task.result ? <OutcomeBadge outcome={task.result.outcome} className="shrink-0" /> : null}
                </span>
                {task.result ? <span className="mt-1 block text-sm text-ink-2">{task.result.summary}</span> : null}
                {task.result?.evidence.length ? (
                  <ul className="mt-2 space-y-0.5 border-s-2 border-line ps-2.5" aria-label={t("today.evidence")}>
                    {task.result.evidence.slice(0, 2).map((e, i) => (
                      <EvidenceLine key={i} e={e} />
                    ))}
                    {task.result.evidence.length > 2 ? <li className="text-xs text-ink-3">{t("today.moreEvidence", { count: task.result.evidence.length - 2 })}</li> : null}
                  </ul>
                ) : null}
                <span className="mt-2 block text-xs text-ink-3">
                  {agentName(d.agents, task.ownerAgentId)} · <time dateTime={task.updatedAt}>{fmt.relative(task.updatedAt)}</time>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function AgentRow({ agent, status }: { agent: AgentDefinition; status: AgentStatus }) {
  return (
    <li>
      <Link to="/team" search={{ agent: agent.id }} className="flex items-start gap-3 px-4 py-3 transition-colors hover:bg-hover">
        <AgentAvatar agent={agent} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center justify-between gap-2">
            <span className="truncate text-base font-medium text-ink">{agent.name}</span>
            <AgentStateLabel state={status.state} className="shrink-0 text-xs" />
          </span>
          {status.detail ? <span className="mt-0.5 block text-sm text-ink-2">{status.detail}</span> : null}
        </span>
      </Link>
    </li>
  );
}

function TeamNow({ d }: { d: TodaySummary }) {
  const { t } = useI18n();
  const busy = d.agents.filter((a) => a.status.state !== "idle");
  const free = d.agents.filter((a) => a.status.state === "idle");
  return (
    <Section title={t("today.now")} id="today-now" action={<SectionLink to="/team">{t("today.toTeam")}</SectionLink>}>
      <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-raised">
        {busy.length ? (
          <ul className="divide-y divide-line">
            {busy.map(({ agent, status }) => (
              <AgentRow key={agent.id} agent={agent} status={status} />
            ))}
          </ul>
        ) : (
          <p className="px-4 py-3 text-sm text-ink-2">{t("today.nobodyWorking")}</p>
        )}
        {free.length ? (
          <p className={cn("flex items-start gap-2 px-4 py-3 text-sm text-ink-3", "border-t border-line")}>
            <span className="flex shrink-0 -space-x-1.5 rtl:space-x-reverse" aria-hidden="true">
              {free.slice(0, 4).map(({ agent }) => (
                <AgentAvatar key={agent.id} agent={agent} size="sm" className="ring-2 ring-surface" />
              ))}
            </span>
            <span className="min-w-0">{t("today.free", { names: free.map((a) => a.agent.name).join(", ") })}</span>
          </p>
        ) : null}
      </div>
    </Section>
  );
}

function Goals({ d }: { d: TodaySummary }) {
  const { t, fmt } = useI18n();
  return (
    <Section title={t("today.goals")} id="today-goals" action={d.goals.length ? <SectionLink to="/goals">{t("today.allGoals")}</SectionLink> : null}>
      {d.goals.length === 0 ? (
        <EmptyState compact icon={Target} title={t("goals.empty")} action={<SectionLink to="/goals">{t("today.addGoal")}</SectionLink>} />
      ) : (
        <ul className="space-y-4 rounded-xl border border-line bg-surface px-4 py-3.5 shadow-raised">
          {d.goals.map(({ goal, progress }) => (
            <li key={goal.id}>
              <div className="flex items-baseline justify-between gap-3">
                <span className="min-w-0 text-sm text-ink">{goal.title}</span>
                <span className="tabular shrink-0 text-xs font-medium text-ink-2">{progress === undefined ? t("goals.notMeasuredShort") : fmt.percent(progress)}</span>
              </div>
              {progress !== undefined ? <Progress value={progress} label={goal.title} className="mt-2" /> : null}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

export function TodayScreen() {
  const { t, fmt } = useI18n();
  const { openCommandBar } = useCommandBar();
  const today = useApiQuery("today");
  const now = new Date();
  const d = today.data;

  return (
    <Page>
      <PageHeader
        title={t(greetingKey(now))}
        description={fmt.date(now.toISOString(), "long")}
        meta={d ? <Summary d={d} /> : null}
        actions={
          <Button onClick={openCommandBar} aria-keyshortcuts="Control+K">
            <MessageSquare aria-hidden="true" />
            {t("today.askChief")}
            <KeyHint className="ms-1 hidden sm:inline">Ctrl K</KeyHint>
          </Button>
        }
      />
      {today.isError ? <ErrorState error={today.error} onRetry={() => void today.refetch()} /> : null}
      {today.isLoading ? <LoadingRows rows={4} /> : null}
      {d ? (
        <div className="grid gap-10 lg:grid-cols-[minmax(0,1fr)_320px] lg:gap-8 xl:gap-10">
          <div className="min-w-0 space-y-10">
            <Waiting d={d} />
            <Results d={d} />
          </div>
          <div className="min-w-0 space-y-10">
            <TeamNow d={d} />
            <Goals d={d} />
            {d.quietLines.length ? (
              <Section title={t("today.quiet")} id="today-quiet">
                <ul className="space-y-2">
                  {d.quietLines.map((line, i) => (
                    <li key={i} className="flex items-start gap-2 text-sm text-ink-3">
                      <Moon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
                      {line}
                    </li>
                  ))}
                </ul>
              </Section>
            ) : null}
          </div>
        </div>
      ) : null}
    </Page>
  );
}
