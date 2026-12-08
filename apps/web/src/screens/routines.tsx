import { useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, Moon } from "lucide-react";
import type { Locale, Routine, Trigger } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n, type TFn } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { describeCron } from "../lib/cron.ts";
import { cn } from "../lib/cn.ts";
import { AgentAvatar, EmptyState, ErrorState, LoadingRows, PageHeader, Section } from "../components/common.tsx";
import { Button } from "../components/ui/button.tsx";
import { Label, NativeSelect } from "../components/ui/input.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { toast } from "../components/toaster.tsx";

function dayNames(locale: Locale, style: "long" | "short"): string[] {
  const f = new Intl.DateTimeFormat(locale === "nl" ? "nl-NL" : "en-GB", { weekday: style });
  return Array.from({ length: 7 }, (_, d) => f.format(new Date(2024, 0, 7 + d)));
}

function listJoin(locale: Locale, items: string[]): string {
  return new Intl.ListFormat(locale === "nl" ? "nl-NL" : "en-GB", { style: "long", type: "conjunction" }).format(items);
}

/** Plain-language trigger ("elke werkdag om 09:00"). */
export function describeTrigger(tr: Trigger, t: TFn, locale: Locale): string {
  switch (tr.kind) {
    case "cron": {
      const d = describeCron(tr.expr);
      if (d.kind === "daily") return t("trigger.daily", { times: listJoin(locale, d.times) });
      if (d.kind === "weekdays") return t("trigger.weekdays", { times: listJoin(locale, d.times) });
      if (d.kind === "weekly") return t("trigger.weekly", { days: listJoin(locale, d.days.map((n) => dayNames(locale, "long")[n]!)), times: listJoin(locale, d.times) });
      if (d.kind === "every-minutes") return t("trigger.everyMinutes", { n: d.minutes });
      if (d.kind === "every-hours") return t("trigger.everyHours", { n: d.hours });
      return t("trigger.cron", { expr: tr.expr });
    }
    case "interval":
      return tr.everyMinutes % 60 === 0 ? t("trigger.everyHours", { n: tr.everyMinutes / 60 }) : t("trigger.everyMinutes", { n: tr.everyMinutes });
    case "once":
      return t("trigger.once", { when: new Date(tr.at).toLocaleString(locale === "nl" ? "nl-NL" : "en-GB", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }) });
    case "webhook":
      return t("trigger.webhook", { path: tr.path });
    case "feed":
      return t("trigger.feed", { url: tr.url });
    case "page-change":
      return t("trigger.pageChange", { url: tr.url });
    case "folder":
      return t("trigger.folder", { path: tr.path });
    case "email":
      return t("trigger.email", { filter: tr.filter });
    case "app-event":
      return t("trigger.appEvent", { source: tr.source, event: tr.event });
    case "goal-check":
      return t("trigger.goalCheck");
  }
}

function startOfWeek(d: Date): Date {
  const s = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  s.setDate(s.getDate() - ((s.getDay() + 6) % 7));
  return s;
}

function WeekCalendar({ routines }: { routines: Routine[] }) {
  const { t, locale, fmt } = useI18n();
  const [offset, setOffset] = useState(0);
  const from = useMemo(() => {
    const s = startOfWeek(new Date());
    s.setDate(s.getDate() + offset * 7);
    return s;
  }, [offset]);
  const to = useMemo(() => new Date(from.getFullYear(), from.getMonth(), from.getDate() + 7), [from]);
  const cal = useApiQuery("calendar", { query: { from: from.toISOString(), to: to.toISOString() } });
  const agents = useApiQuery("listAgents");
  const days = Array.from({ length: 7 }, (_, i) => new Date(from.getFullYear(), from.getMonth(), from.getDate() + i));
  const names = dayNames(locale, "short");
  const todayKey = new Date().toDateString();
  const byDay = new Map<string, { routineId: string; at: string }[]>();
  for (const e of cal.data ?? []) {
    const k = new Date(e.at).toDateString();
    byDay.set(k, [...(byDay.get(k) ?? []), e]);
  }
  return (
    <div className="rounded-xl border border-line bg-surface">
      <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
        <p className="text-sm font-medium text-ink">
          {fmt.date(from.toISOString())} – {fmt.date(new Date(to.getTime() - 1).toISOString())}
        </p>
        <div className="flex items-center gap-1">
          <Button size="icon-sm" variant="ghost" onClick={() => setOffset((o) => o - 1)} aria-label={t("routines.prevWeek")}>
            <ChevronLeft aria-hidden="true" />
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setOffset(0)} disabled={offset === 0}>
            {t("routines.thisWeek")}
          </Button>
          <Button size="icon-sm" variant="ghost" onClick={() => setOffset((o) => o + 1)} aria-label={t("routines.nextWeek")}>
            <ChevronRight aria-hidden="true" />
          </Button>
        </div>
      </div>
      {cal.isError ? <div className="p-4"><ErrorState error={cal.error} onRetry={() => void cal.refetch()} /></div> : null}
      <div className="grid grid-cols-1 divide-y divide-line sm:grid-cols-7 sm:divide-x sm:divide-y-0 rtl:divide-x-reverse">
        {days.map((d) => {
          const list = byDay.get(d.toDateString()) ?? [];
          const isToday = d.toDateString() === todayKey;
          return (
            <div key={d.toISOString()} className="min-h-40 p-2">
              <p className={cn("mb-2 px-1 text-xs", isToday ? "font-semibold text-accent-text" : "text-ink-3")}>
                {names[d.getDay()]} {d.getDate()}
              </p>
              <ul className="space-y-1">
                {list.slice(0, 8).map((e, i) => {
                  const r = routines.find((x) => x.id === e.routineId);
                  const a = agents.data?.find((x) => x.agent.id === r?.agentId)?.agent;
                  return (
                    <li key={i} className="flex items-center gap-1.5 rounded-md bg-sunken px-1.5 py-1" title={r?.name}>
                      {a ? <AgentAvatar agent={a} size="sm" className="size-4 text-[8px]" /> : null}
                      <span className="tabular text-[11px] text-ink-3">{fmt.time(e.at)}</span>
                      <span className="min-w-0 truncate text-[11px] text-ink-2">{r?.name ?? e.routineId}</span>
                    </li>
                  );
                })}
                {list.length > 8 ? <li className="px-1.5 text-[11px] text-ink-3">{t("routines.more", { count: list.length - 8 })}</li> : null}
              </ul>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function RoutineRow({ r }: { r: Routine }) {
  const { t, fmt, locale } = useI18n();
  const agents = useApiQuery("listAgents");
  const agent = agents.data?.find((x) => x.agent.id === r.agentId)?.agent;
  const save = useApiMutation("saveRoutine", {
    invalidate: ["routines", "calendar"],
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const update = (patch: Partial<Routine>) => save.mutate({ params: { id: r.id }, body: { ...r, ...patch } });
  const id = (s: string) => `${r.id}-${s}`;
  return (
    <article className={cn("rounded-xl border border-line bg-surface p-4", !r.enabled && "opacity-70")}>
      <div className="flex flex-wrap items-start gap-3">
        {agent ? <AgentAvatar agent={agent} /> : null}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-semibold text-ink">{r.name}</h3>
            {r.quietWhenNothing ? (
              <span className="inline-flex items-center gap-1 text-xs text-ink-3">
                <Moon className="size-3" aria-hidden="true" />
                {t("routines.quiet")}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-[13px] text-ink-2">{describeTrigger(r.trigger, t, locale)} · {agent?.name ?? r.agentId}</p>
          <p className="mt-1.5 text-[13px] text-ink-3">{r.instruction}</p>
          <p className="mt-1.5 text-xs text-ink-3">
            {r.lastRunAt ? t("routines.lastRun", { when: fmt.relative(r.lastRunAt) }) : t("routines.neverRan")}
            {r.nextRunAt ? ` · ${t("routines.nextRun", { when: fmt.dateTime(r.nextRunAt) })}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor={id("enabled")} className="text-xs">{t("routines.enabled")}</Label>
          <Switch id={id("enabled")} checked={r.enabled} onCheckedChange={(v) => update({ enabled: v })} disabled={save.isPending} />
        </div>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-line pt-3">
        <div className="flex items-center gap-2">
          <Switch id={id("quiet")} checked={r.quietWhenNothing} onCheckedChange={(v) => update({ quietWhenNothing: v })} disabled={save.isPending} />
          <Label htmlFor={id("quiet")} className="text-xs">{t("routines.quietWhenNothing")}</Label>
        </div>
        <div className="flex items-center gap-2">
          <Switch id={id("wake")} checked={r.wakePc} onCheckedChange={(v) => update({ wakePc: v })} disabled={save.isPending} />
          <Label htmlFor={id("wake")} className="text-xs">{t("routines.wakePc")}</Label>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor={id("catchup")} className="text-xs">{t("routines.catchUp")}</Label>
          <NativeSelect id={id("catchup")} value={r.catchUp} onChange={(e) => update({ catchUp: e.target.value as Routine["catchUp"] })} className="h-8 w-auto text-xs">
            <option value="skip">{t("catchUp.skip")}</option>
            <option value="run-once">{t("catchUp.run-once")}</option>
            <option value="run-all">{t("catchUp.run-all")}</option>
          </NativeSelect>
        </div>
      </div>
    </article>
  );
}

export function RoutinesScreen() {
  const { t } = useI18n();
  const routines = useApiQuery("routines");
  return (
    <Page wide>
      <PageHeader title={t("routines.title")} description={t("routines.description")} />
      {routines.isError ? <ErrorState error={routines.error} onRetry={() => void routines.refetch()} /> : null}
      {routines.isLoading ? <LoadingRows rows={4} /> : null}
      {routines.data ? (
        <div className="space-y-10">
          <WeekCalendar routines={routines.data} />
          <Section title={t("routines.all", { count: routines.data.length })} id="routines-all">
            {routines.data.length ? (
              <div className="grid gap-3 lg:grid-cols-2">
                {routines.data.map((r) => (
                  <RoutineRow key={r.id} r={r} />
                ))}
              </div>
            ) : (
              <EmptyState title={t("routines.empty")} />
            )}
          </Section>
        </div>
      ) : null}
    </Page>
  );
}
