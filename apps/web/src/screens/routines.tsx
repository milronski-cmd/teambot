import { useMemo, useState } from "react";
import { ChevronLeft, ChevronRight, CircleAlert, CircleCheck, Loader, Moon, Pencil, Plus, Trash2 } from "lucide-react";
import { RoutineResult, newId, type Job, type Locale, type Routine, type Trigger } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n, type TFn } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { describeCron, parseCron } from "../lib/cron.ts";
import { cn } from "../lib/cn.ts";
import { AgentAvatar, EmptyState, ErrorState, LoadingRows, PageHeader, Section } from "../components/common.tsx";
import { Badge, type BadgeTone } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogContent } from "../components/ui/dialog.tsx";
import { Input, Label, NativeSelect, Textarea } from "../components/ui/input.tsx";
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
      if (d.kind === "hourly") return t("trigger.hourly", { minute: String(d.minute).padStart(2, "0") });
      return t("trigger.cron", { expr: tr.expr });
    }
    case "interval":
      if (tr.everyMinutes === 60) return t("trigger.everyHour");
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
  const [showSystem, setShowSystem] = useState(false);
  const system = useMemo(() => new Set(routines.filter((r) => r.job).map((r) => r.id)), [routines]);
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
    <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-raised">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <p className="text-base font-medium text-ink">
          {fmt.date(from.toISOString())} – {fmt.date(new Date(to.getTime() - 1).toISOString())}
        </p>
        <div className="flex items-center gap-1">
          {system.size ? (
            <label className="me-2 flex items-center gap-2 text-sm text-ink-3">
              <Switch checked={showSystem} onCheckedChange={setShowSystem} aria-label={t("routines.showSystem")} />
              <span className="hidden sm:inline">{t("routines.showSystem")}</span>
            </label>
          ) : null}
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
          const all = byDay.get(d.toDateString()) ?? [];
          const list = showSystem ? all : all.filter((e) => !system.has(e.routineId));
          const hidden = showSystem ? 0 : new Set(all.filter((e) => system.has(e.routineId)).map((e) => e.routineId)).size;
          const groups = new Map<string, string[]>();
          for (const e of [...list].sort((a, b) => a.at.localeCompare(b.at))) groups.set(e.routineId, [...(groups.get(e.routineId) ?? []), e.at]);
          const entries = [...groups];
          const isToday = d.toDateString() === todayKey;
          return (
            <div key={d.toISOString()} className={cn("p-2 sm:min-h-32", isToday && "bg-accent-soft/30")}>
              <p className={cn("mb-2 px-1 text-xs", isToday ? "font-semibold text-accent-text" : "text-ink-3")}>
                {names[d.getDay()]} {d.getDate()}
              </p>
              <ul className="space-y-1">
                {entries.slice(0, 6).map(([routineId, times]) => {
                  const r = routines.find((x) => x.id === routineId);
                  const a = agents.data?.find((x) => x.agent.id === r?.agentId)?.agent;
                  return (
                    <li key={routineId} className="rounded-md bg-sunken px-1.5 py-1" title={r?.name}>
                      <span className="flex items-center gap-1.5">
                        {a ? <AgentAvatar agent={a} size="xs" /> : null}
                        <span className="min-w-0 truncate text-2xs font-medium text-ink-2">{r?.name ?? routineId}</span>
                      </span>
                      <span className="tabular mt-0.5 flex flex-wrap gap-x-1.5 text-2xs text-ink-3">
                        {times.map((at) => (
                          <time key={at} dateTime={at}>{fmt.time(at)}</time>
                        ))}
                      </span>
                    </li>
                  );
                })}
                {entries.length > 6 ? <li className="px-1.5 text-2xs text-ink-3">{t("routines.more", { count: entries.length - 6 })}</li> : null}
                {hidden > 0 ? <li className="px-1.5 text-2xs text-ink-3">{t("routines.systemRuns", { count: hidden })}</li> : null}
              </ul>
            </div>
          );
        })}
      </div>
    </div>
  );
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
type TriggerKind = "cron" | "interval" | "once" | "webhook" | "feed" | "page-change" | "goal-check";
const TRIGGER_KINDS: TriggerKind[] = ["cron", "interval", "once", "webhook", "feed", "page-change", "goal-check"];

/** A trigger with only the fields the form edits; kinds the form does not offer are kept as they are. */
function defaultTrigger(kind: TriggerKind, goalId: string | undefined): Trigger {
  switch (kind) {
    case "cron":
      return { kind, expr: "0 9 * * 1-5", tz: "Europe/Amsterdam" };
    case "interval":
      return { kind, everyMinutes: 60 };
    case "once":
      return { kind, at: new Date(Date.now() + 3600_000).toISOString() };
    case "webhook":
      return { kind, path: "" };
    case "feed":
      return { kind, url: "" };
    case "page-change":
      return { kind, url: "" };
    case "goal-check":
      return { kind, goalId: goalId ?? "" };
  }
}

/** 32 random characters for a webhook token (the contract asks for at least 16). */
export function newHookToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_");
}

/** Local datetime-local value for an ISO time. */
const localInput = (iso: string) => {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

export function triggerValid(tr: Trigger): boolean {
  switch (tr.kind) {
    case "cron":
      return parseCron(tr.expr) !== null;
    case "interval":
      return Number.isInteger(tr.everyMinutes) && tr.everyMinutes > 0;
    case "once":
      return !Number.isNaN(Date.parse(tr.at));
    case "webhook":
      return /^[a-z0-9][a-z0-9/_-]*$/i.test(tr.path);
    case "feed":
    case "page-change":
      return /^https?:\/\//.test(tr.url);
    case "goal-check":
      return !!tr.goalId;
    default:
      return true;
  }
}

function RoutineDialog({ routine, onClose }: { routine?: Routine; onClose: () => void }) {
  const { t, locale } = useI18n();
  const agents = useApiQuery("listAgents");
  const goals = useApiQuery("listGoals");
  const [draft, setDraft] = useState<Routine>(
    () =>
      routine ?? {
        id: newId("rtn"), name: "", instruction: "", trigger: defaultTrigger("cron", undefined), budget: {}, catchUp: "run-once", wakePc: false, quietWhenNothing: true, enabled: true, createdAt: new Date().toISOString(),
      },
  );
  const save = useApiMutation("saveRoutine", {
    invalidate: ["routines", "calendar", "jobs"],
    onSuccess: (r) => {
      toast({ title: t("routines.saved", { name: r.name }), tone: "success" });
      onClose();
    },
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
  const tr = draft.trigger;
  const setTrigger = (next: Trigger) => setDraft({ ...draft, trigger: next });
  const editable = (TRIGGER_KINDS as string[]).includes(tr.kind);
  const valid = draft.name.trim() && (draft.job || (draft.agentId && draft.instruction.trim())) && triggerValid(tr);
  return (
    <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent title={routine ? t("routines.edit", { name: routine.name }) : t("routines.new")} closeLabel={t("common.close")} className="max-w-xl">
        <form
          className="space-y-4 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate({ params: { id: draft.id }, body: { ...draft, name: draft.name.trim(), instruction: draft.instruction.trim() } });
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="r-name">{t("routines.name")}</Label>
              <Input id="r-name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} required />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="r-agent">{t("routines.agent")}</Label>
              <NativeSelect id="r-agent" value={draft.agentId ?? ""} onChange={(e) => setDraft({ ...draft, agentId: e.target.value || undefined })} disabled={!!draft.job}>
                <option value="">{draft.job ? t("routines.system") : t("routines.pickAgent")}</option>
                {agents.data?.map(({ agent }) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </NativeSelect>
            </div>
          </div>
          {!draft.job ? (
            <div className="space-y-1.5">
              <Label htmlFor="r-instr">{t("routines.instruction")}</Label>
              <Textarea id="r-instr" value={draft.instruction} onChange={(e) => setDraft({ ...draft, instruction: e.target.value })} rows={3} placeholder={t("routines.instructionPlaceholder")} />
            </div>
          ) : (
            <p className="text-xs text-ink-3">{t("routines.systemJob", { kind: draft.job.kind })}</p>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="r-kind">{t("routines.when")}</Label>
            <NativeSelect id="r-kind" value={tr.kind} onChange={(e) => setTrigger(defaultTrigger(e.target.value as TriggerKind, goals.data?.[0]?.id))} disabled={!editable}>
              {TRIGGER_KINDS.map((k) => <option key={k} value={k}>{t(`triggerKind.${k}`)}</option>)}
              {!editable ? <option value={tr.kind}>{tr.kind}</option> : null}
            </NativeSelect>
          </div>
          {tr.kind === "cron" ? (
            <div className="space-y-1.5">
              <Label htmlFor="r-cron">{t("routines.cron")}</Label>
              <Input id="r-cron" value={tr.expr} onChange={(e) => setTrigger({ ...tr, expr: e.target.value })} className="font-mono" />
              <p className="text-xs text-ink-3">{parseCron(tr.expr) ? describeTrigger(tr, t, locale) : t("goals.cronInvalid")}</p>
            </div>
          ) : tr.kind === "interval" ? (
            <div className="space-y-1.5">
              <Label htmlFor="r-every">{t("routines.everyMinutes")}</Label>
              <Input id="r-every" type="number" min={1} value={tr.everyMinutes} onChange={(e) => setTrigger({ ...tr, everyMinutes: Math.max(1, Math.round(Number(e.target.value) || 1)) })} className="w-32" />
            </div>
          ) : tr.kind === "once" ? (
            <div className="space-y-1.5">
              <Label htmlFor="r-at">{t("routines.at")}</Label>
              <Input id="r-at" type="datetime-local" value={localInput(tr.at)} onChange={(e) => e.target.value && setTrigger({ ...tr, at: new Date(e.target.value).toISOString() })} className="w-60" />
            </div>
          ) : tr.kind === "webhook" ? (
            <div className="space-y-1.5">
              <Label htmlFor="r-path">{t("routines.hookPath")}</Label>
              <Input id="r-path" value={tr.path} onChange={(e) => setTrigger({ ...tr, path: e.target.value.trim() })} className="font-mono" placeholder="nieuwe-lead" />
              <p className="text-xs text-ink-3">{t("routines.hookHelp", { path: tr.path || "…" })}</p>
              <label className="flex items-center gap-2 pt-1 text-base text-ink-2">
                <Switch
                  checked={!!tr.token}
                  onCheckedChange={(on) => {
                    if (on) setTrigger({ ...tr, token: newHookToken() });
                    else {
                      const { token: _off, ...rest } = tr;
                      setTrigger(rest);
                    }
                  }}
                />
                {t("routines.hookExternal")}
              </label>
              {tr.token ? (
                <div className="space-y-1">
                  <Label htmlFor="r-token">{t("routines.hookToken")}</Label>
                  <div className="flex gap-2">
                    <Input id="r-token" readOnly value={tr.token} className="font-mono text-xs" onFocus={(e) => e.currentTarget.select()} />
                    <Button size="sm" onClick={() => setTrigger({ ...tr, token: newHookToken() })}>{t("routines.hookNewToken")}</Button>
                  </div>
                  <p className="text-xs text-ink-3">{t("routines.hookTokenHelp")}</p>
                </div>
              ) : (
                <p className="text-xs text-ink-3">{t("routines.hookSessionOnly")}</p>
              )}
            </div>
          ) : tr.kind === "feed" || tr.kind === "page-change" ? (
            <div className="space-y-1.5">
              <Label htmlFor="r-url">URL</Label>
              <Input id="r-url" type="url" value={tr.url} onChange={(e) => setTrigger({ ...tr, url: e.target.value })} placeholder="https://" />
            </div>
          ) : tr.kind === "goal-check" ? (
            <div className="space-y-1.5">
              <Label htmlFor="r-goal">{t("routines.goal")}</Label>
              <NativeSelect id="r-goal" value={tr.goalId} onChange={(e) => setTrigger({ ...tr, goalId: e.target.value })}>
                {goals.data?.map((g) => <option key={g.id} value={g.id}>{g.title}</option>)}
              </NativeSelect>
            </div>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={onClose}>{t("common.cancel")}</Button>
            <Button type="submit" variant="primary" disabled={!valid || save.isPending}>{t("common.save")}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const JOB_TONE: Record<Job["status"], BadgeTone> = { queued: "neutral", running: "accent", waiting: "warning", succeeded: "success", failed: "danger", cancelled: "neutral" };

/** What the scheduler actually did: the latest jobs with their result (nothing found / summary / needs you). */
function JobTimeline({ routines }: { routines: Routine[] }) {
  const { t, fmt } = useI18n();
  const jobs = useApiQuery("jobs", { query: { limit: 30 } });
  return (
    <Section title={t("routines.jobs")} id="routines-jobs">
      {jobs.isLoading ? <LoadingRows rows={3} /> : null}
      {jobs.isError ? <ErrorState error={jobs.error} onRetry={() => void jobs.refetch()} /> : null}
      {jobs.data && !jobs.data.length ? <p className="text-sm text-ink-3">{t("routines.noJobs")}</p> : null}
      <ol className="divide-y divide-line rounded-xl border border-line bg-surface empty:hidden">
        {jobs.data?.map((j) => {
          const r = routines.find((x) => x.id === j.routineId);
          const result = j.result !== undefined ? RoutineResult.safeParse(j.result) : undefined;
          const Icon = j.status === "failed" ? CircleAlert : j.status === "running" ? Loader : CircleCheck;
          return (
            <li key={j.id} className="flex flex-wrap items-start gap-3 px-4 py-2.5">
              <Icon className={cn("mt-0.5 size-4 shrink-0", j.status === "failed" ? "text-danger-text" : "text-ink-3")} aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="text-sm text-ink">
                  {r?.name ?? j.kind} <span className="text-xs text-ink-3">· {fmt.dateTime(j.finishedAt ?? j.runAt)}</span>
                </p>
                {result?.success ? (
                  <p className="text-xs text-ink-2">{result.data.nothing ? t("routines.nothingFound") : (result.data.summary ?? "")}</p>
                ) : null}
                {j.lastError ? <p className="text-xs text-danger-text">{j.lastError}{j.attempts > 1 ? ` · ${t("routines.attempts", { n: j.attempts })}` : ""}</p> : null}
              </div>
              {result?.success && result.data.needsYou ? <Badge tone="warning">{t("routines.needsYou")}</Badge> : null}
              <Badge tone={JOB_TONE[j.status]}>{t(`jobStatus.${j.status}`)}</Badge>
            </li>
          );
        })}
      </ol>
    </Section>
  );
}

function RoutineRow({ r, onEdit }: { r: Routine; onEdit: () => void }) {
  const { t, fmt, locale } = useI18n();
  const agents = useApiQuery("listAgents");
  const agent = agents.data?.find((x) => x.agent.id === r.agentId)?.agent;
  const save = useApiMutation("saveRoutine", {
    invalidate: ["routines", "calendar"],
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const update = (patch: Partial<Routine>) => save.mutate({ params: { id: r.id }, body: { ...r, ...patch } });
  const remove = useApiMutation("deleteRoutine", {
    invalidate: ["routines", "calendar"],
    onSuccess: () => toast({ title: t("routines.deleted", { name: r.name }), tone: "success" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
  const id = (s: string) => `${r.id}-${s}`;
  return (
    <article className={cn("rounded-xl border border-line bg-surface p-4 shadow-raised", !r.enabled && "opacity-70")}>
      <div className="flex flex-wrap items-start gap-3">
        {agent ? <AgentAvatar agent={agent} /> : null}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-ink">{r.name}</h3>
            {r.quietWhenNothing ? (
              <span className="inline-flex items-center gap-1 text-xs text-ink-3">
                <Moon className="size-3" aria-hidden="true" />
                {t("routines.quiet")}
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-sm text-ink-2">{describeTrigger(r.trigger, t, locale)} · {agent?.name ?? r.agentId ?? t("routines.system")}</p>
          {r.instruction ? <p className="mt-1.5 line-clamp-2 text-sm text-ink-3" title={r.instruction}>{r.instruction}</p> : null}
          <p className="mt-1.5 text-xs text-ink-3">
            {r.lastRunAt ? t("routines.lastRun", { when: fmt.relative(r.lastRunAt) }) : t("routines.neverRan")}
            {r.nextRunAt ? ` · ${t("routines.nextRun", { when: fmt.dateTime(r.nextRunAt) })}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Label htmlFor={id("enabled")} className="text-xs">{t("routines.enabled")}</Label>
          <Switch id={id("enabled")} checked={r.enabled} onCheckedChange={(v) => update({ enabled: v })} disabled={save.isPending} />
          <Button size="sm" variant="ghost" onClick={onEdit} aria-label={t("routines.edit", { name: r.name })}>
            <Pencil aria-hidden="true" />
          </Button>
          <Button size="sm" variant="ghost" onClick={() => remove.mutate({ params: { id: r.id } })} disabled={remove.isPending} aria-label={t("routines.delete", { name: r.name })}>
            <Trash2 aria-hidden="true" />
          </Button>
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
  const [editing, setEditing] = useState<Routine | "new" | null>(null);
  const own = routines.data?.filter((r) => !r.job) ?? [];
  const system = routines.data?.filter((r) => r.job) ?? [];
  return (
    <Page wide>
      <PageHeader
        title={t("routines.title")}
        description={t("routines.description")}
        actions={
          <Button variant="primary" onClick={() => setEditing("new")}>
            <Plus aria-hidden="true" />
            {t("routines.new")}
          </Button>
        }
      />
      {routines.isError ? <ErrorState error={routines.error} onRetry={() => void routines.refetch()} /> : null}
      {routines.isLoading ? <LoadingRows rows={4} /> : null}
      {routines.data ? (
        <div className="space-y-10">
          <WeekCalendar routines={routines.data} />
          <Section title={t("routines.own")} count={own.length} id="routines-own">
            {own.length ? (
              <div className="grid gap-3 xl:grid-cols-2">
                {own.map((r) => (
                  <RoutineRow key={r.id} r={r} onEdit={() => setEditing(r)} />
                ))}
              </div>
            ) : (
              <EmptyState compact title={t("routines.empty")} body={t("routines.emptyBody")} />
            )}
          </Section>
          {system.length ? (
            <Section title={t("routines.systemTitle")} count={system.length} description={t("routines.systemBody")} id="routines-system">
              <div className="grid gap-3 xl:grid-cols-2">
                {system.map((r) => (
                  <RoutineRow key={r.id} r={r} onEdit={() => setEditing(r)} />
                ))}
              </div>
            </Section>
          ) : null}
          <JobTimeline routines={routines.data} />
        </div>
      ) : null}
      {editing ? <RoutineDialog {...(editing === "new" ? {} : { routine: editing })} onClose={() => setEditing(null)} /> : null}
    </Page>
  );
}
