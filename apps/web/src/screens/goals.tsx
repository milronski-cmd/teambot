import { useState } from "react";
import { ArrowDown, ArrowUp, CheckCircle2, Circle, Pencil, Plus, Target, Trash2, X } from "lucide-react";
import { newId, type Goal, type Kpi, type KpiReading } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { goalProgress, kpiProgress } from "../lib/kpi.ts";
import { AgentAvatar, EmptyState, ErrorState, LoadingRows, PageHeader, SourceLine, Sparkline } from "../components/common.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogContent } from "../components/ui/dialog.tsx";
import { Input, Label, NativeSelect, Textarea } from "../components/ui/input.tsx";
import { Progress } from "../components/ui/progress.tsx";
import { toast } from "../components/toaster.tsx";
import { parseCron } from "../lib/cron.ts";
import { describeTrigger } from "./routines.tsx";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const STATUSES: Goal["status"][] = ["active", "paused", "achieved", "dropped"];

/** Empty strings in number fields mean "not set". */
const num = (v: string): number | undefined => (v.trim() === "" || Number.isNaN(Number(v)) ? undefined : Number(v));

export function GoalDialog({ goal, onClose }: { goal?: Goal; onClose: () => void }) {
  const { t, locale } = useI18n();
  const agents = useApiQuery("listAgents");
  const now = new Date().toISOString();
  const [draft, setDraft] = useState<Goal>(() => goal ?? { id: newId("goal"), title: "", description: "", kpis: [], status: "active", reviewCron: "0 8 * * 1", milestones: [], createdAt: now, updatedAt: now });
  const save = useApiMutation("saveGoal", {
    invalidate: ["listGoals", "today", "goalReadings"],
    onSuccess: (g) => {
      toast({ title: t("goals.saved", { title: g.title }), tone: "success" });
      onClose();
    },
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
  const setKpi = (i: number, patch: Partial<Kpi>) => setDraft({ ...draft, kpis: draft.kpis.map((k, j) => (j === i ? { ...k, ...patch } : k)) });
  const cronText = parseCron(draft.reviewCron) ? describeTrigger({ kind: "cron", expr: draft.reviewCron, tz: "Europe/Amsterdam" }, t, locale) : undefined;
  const valid = draft.title.trim() && cronText !== undefined && draft.kpis.every((k) => k.name.trim() && k.measure.trim() && Number.isFinite(k.target));
  return (
    <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent title={goal ? t("goals.edit", { title: goal.title }) : t("goals.new")} closeLabel={t("common.close")} className="max-w-2xl">
        <form
          className="space-y-5 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate({ params: { id: draft.id }, body: { ...draft, title: draft.title.trim(), updatedAt: new Date().toISOString() } });
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="g-title">{t("goals.fieldTitle")}</Label>
            <Input id="g-title" value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="g-desc">{t("team.fieldDescription")}</Label>
            <Textarea id="g-desc" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} rows={2} />
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor="g-owner">{t("goals.ownerField")}</Label>
              <NativeSelect id="g-owner" value={draft.ownerAgentId ?? ""} onChange={(e) => setDraft({ ...draft, ownerAgentId: e.target.value || undefined })}>
                <option value="">{t("team.nobody")}</option>
                {agents.data?.map(({ agent }) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="g-status">{t("goals.statusField")}</Label>
              <NativeSelect id="g-status" value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as Goal["status"] })}>
                {STATUSES.map((st) => <option key={st} value={st}>{t(`goalStatus.${st}`)}</option>)}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="g-cron">{t("goals.review")}</Label>
              <Input id="g-cron" value={draft.reviewCron} onChange={(e) => setDraft({ ...draft, reviewCron: e.target.value })} className="font-mono" />
              <p className="text-xs text-ink-3">{cronText ?? t("goals.cronInvalid")}</p>
            </div>
          </div>
          <fieldset className="space-y-3">
            <legend className="text-sm font-semibold text-ink-2">{t("goals.kpis")}</legend>
            {draft.kpis.map((k, i) => (
              <div key={k.id} className="grid gap-2 rounded-lg border border-line p-3 sm:grid-cols-6">
                <Input aria-label={t("goals.kpiName")} placeholder={t("goals.kpiName")} value={k.name} onChange={(e) => setKpi(i, { name: e.target.value })} className="sm:col-span-2" />
                <Input aria-label={t("goals.kpiTarget")} placeholder={t("goals.kpiTarget")} type="number" step="any" value={Number.isFinite(k.target) ? k.target : ""} onChange={(e) => setKpi(i, { target: num(e.target.value) ?? Number.NaN })} />
                <Input aria-label={t("goals.kpiUnit")} placeholder={t("goals.kpiUnit")} value={k.unit} onChange={(e) => setKpi(i, { unit: e.target.value })} />
                <NativeSelect aria-label={t("goals.kpiDirection")} value={k.direction} onChange={(e) => setKpi(i, { direction: e.target.value as Kpi["direction"] })}>
                  <option value="up">{t("goals.higherBetter")}</option>
                  <option value="down">{t("goals.lowerIsBetter")}</option>
                </NativeSelect>
                <Button type="button" variant="ghost" onClick={() => setDraft({ ...draft, kpis: draft.kpis.filter((_, j) => j !== i) })} aria-label={t("goals.removeKpi", { name: k.name || String(i + 1) })}>
                  <X aria-hidden="true" />
                </Button>
                <Input aria-label={t("goals.kpiMeasure")} placeholder="gsc:clicks site=example.nl 28d" value={k.measure} onChange={(e) => setKpi(i, { measure: e.target.value })} className="font-mono sm:col-span-4" />
                <Input
                  aria-label={t("goals.kpiBaseline")}
                  placeholder={t("goals.kpiBaseline")}
                  type="number"
                  step="any"
                  value={k.baseline ?? ""}
                  onChange={(e) => {
                    const { baseline: _old, ...rest } = k;
                    const v = num(e.target.value);
                    setDraft({ ...draft, kpis: draft.kpis.map((x, j) => (j === i ? (v === undefined ? rest : { ...rest, baseline: v }) : x)) });
                  }}
                  className="sm:col-span-2"
                />
              </div>
            ))}
            <Button type="button" size="sm" onClick={() => setDraft({ ...draft, kpis: [...draft.kpis, { id: newId("kpi"), name: "", unit: "", target: Number.NaN, direction: "up", measure: "" }] })}>
              <Plus aria-hidden="true" />
              {t("goals.addKpi")}
            </Button>
          </fieldset>
          <fieldset className="space-y-2">
            <legend className="text-sm font-semibold text-ink-2">{t("goals.milestones")}</legend>
            {draft.milestones.map((m, i) => (
              <div key={i} className="flex items-center gap-2">
                <input type="checkbox" checked={m.done} onChange={(e) => setDraft({ ...draft, milestones: draft.milestones.map((x, j) => (j === i ? { ...x, done: e.target.checked } : x)) })} aria-label={t("goals.milestoneDone", { title: m.title })} />
                <Input aria-label={t("goals.milestoneTitle")} value={m.title} onChange={(e) => setDraft({ ...draft, milestones: draft.milestones.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)) })} />
                <Input
                  aria-label={t("goals.milestoneDue")}
                  type="date"
                  value={m.due?.slice(0, 10) ?? ""}
                  onChange={(e) => {
                    const { due: _old, ...rest } = m;
                    setDraft({ ...draft, milestones: draft.milestones.map((x, j) => (j === i ? (e.target.value ? { ...rest, due: new Date(`${e.target.value}T12:00:00`).toISOString() } : rest) : x)) });
                  }}
                  className="w-40"
                />
                <Button type="button" variant="ghost" onClick={() => setDraft({ ...draft, milestones: draft.milestones.filter((_, j) => j !== i) })} aria-label={t("goals.removeMilestone", { title: m.title || String(i + 1) })}>
                  <X aria-hidden="true" />
                </Button>
              </div>
            ))}
            <Button type="button" size="sm" onClick={() => setDraft({ ...draft, milestones: [...draft.milestones, { title: "", done: false }] })}>
              <Plus aria-hidden="true" />
              {t("goals.addMilestone")}
            </Button>
          </fieldset>
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={onClose}>{t("common.cancel")}</Button>
            <Button type="submit" variant="primary" disabled={!valid || save.isPending}>{t("common.save")}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function KpiTile({ kpi, readings }: { kpi: Kpi; readings: KpiReading[] }) {
  const { t, fmt } = useI18n();
  const p = kpiProgress(kpi);
  const values = readings.filter((r) => r.kpiId === kpi.id).sort((a, b) => a.at.localeCompare(b.at)).map((r) => r.value);
  const delta = kpi.current !== undefined && kpi.baseline !== undefined ? kpi.current - kpi.baseline : undefined;
  const good = delta === undefined ? undefined : kpi.direction === "up" ? delta >= 0 : delta <= 0;
  const digits = Number.isInteger(kpi.target) && (kpi.current === undefined || Number.isInteger(kpi.current)) ? 0 : 1;
  return (
    <div className="rounded-lg border border-line bg-surface p-4">
      <div className="flex items-start justify-between gap-3">
        <p className="text-sm font-medium text-ink-2">{kpi.name}</p>
        <Sparkline values={values} direction={kpi.direction} label={t("goals.trend", { name: kpi.name })} />
      </div>
      {kpi.current === undefined ? (
        <p className="mt-1 text-md font-medium text-ink-3">{t("goals.notMeasuredShort")}</p>
      ) : (
        <p className="mt-1 flex items-baseline gap-1.5">
          <span className="tabular text-2xl font-semibold tracking-[-0.01em] text-ink">{fmt.number(kpi.current, digits)}</span>
          <span className="tabular text-sm text-ink-3">
            / {fmt.number(kpi.target, digits)} {kpi.unit}
          </span>
        </p>
      )}
      {kpi.current === undefined ? (
        <p className="tabular mt-0.5 text-xs text-ink-3">
          {t("goals.targetLine", { target: `${fmt.number(kpi.target, digits)} ${kpi.unit}`.trim() })}
          {kpi.baseline !== undefined ? ` · ${t("goals.baselineLine", { baseline: fmt.number(kpi.baseline, digits) })}` : ""}
        </p>
      ) : null}
      {p !== undefined ? <Progress value={p} label={kpi.name} className="mt-3" tone={p >= 1 ? "success" : "accent"} /> : null}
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
      <p className="mt-1 truncate font-mono text-2xs text-ink-3" title={kpi.measure}>
        {kpi.measure}
      </p>
    </div>
  );
}

function GoalCard({ goal, onEdit }: { goal: Goal; onEdit: () => void }) {
  const { t, fmt } = useI18n();
  const [confirm, setConfirm] = useState(false);
  const onError = (err: unknown) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" });
  const save = useApiMutation("saveGoal", { invalidate: ["listGoals", "today"], onError });
  const remove = useApiMutation("deleteGoal", {
    invalidate: ["listGoals", "today"],
    onSuccess: () => toast({ title: t("goals.deleted", { title: goal.title }), tone: "success" }),
    onError,
  });
  const agents = useApiQuery("listAgents");
  const readings = useApiQuery("goalReadings", { params: { id: goal.id } });
  const owner = agents.data?.find((x) => x.agent.id === goal.ownerAgentId)?.agent;
  const progress = goalProgress(goal);
  return (
    <article className="rounded-xl border border-line bg-surface p-5" aria-label={goal.title}>
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-md font-semibold text-ink">{goal.title}</h2>
            {goal.status !== "active" ? <Badge tone={goal.status === "achieved" ? "success" : "neutral"}>{t(`goalStatus.${goal.status}`)}</Badge> : null}
          </div>
          {goal.description ? <p className="mt-0.5 text-sm text-ink-3">{goal.description}</p> : null}
          {owner ? (
            <p className="mt-2 flex items-center gap-2 text-xs text-ink-3">
              <AgentAvatar agent={owner} size="sm" />
              {t("goals.owner", { name: owner.name })}
            </p>
          ) : null}
        </div>
        <div className="flex items-start gap-3">
          {progress !== undefined ? (
            <div className="w-40 text-end">
              <p className="tabular text-xl font-semibold text-ink">{fmt.percent(progress)}</p>
              <Progress value={progress} label={goal.title} className="mt-1.5" />
            </div>
          ) : null}
          <Button size="sm" variant="ghost" onClick={onEdit} aria-label={t("goals.edit", { title: goal.title })}>
            <Pencil aria-hidden="true" />
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setConfirm(true)} aria-label={t("goals.delete", { title: goal.title })}>
            <Trash2 aria-hidden="true" />
          </Button>
        </div>
      </div>
      {confirm ? (
        <Dialog open onOpenChange={setConfirm}>
          <DialogContent title={t("goals.delete", { title: goal.title })} description={t("goals.deleteBody")} closeLabel={t("common.close")}>
            <div className="flex justify-end gap-2 p-5">
              <Button onClick={() => setConfirm(false)}>{t("common.cancel")}</Button>
              <Button
                variant="danger"
                onClick={() => {
                  setConfirm(false);
                  remove.mutate({ params: { id: goal.id } });
                }}
              >
                {t("goals.deleteConfirm")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
      <div className="mt-5 grid gap-3 md:grid-cols-2">
        {goal.kpis.map((k) => (
          <KpiTile key={k.id} kpi={k} readings={readings.data ?? []} />
        ))}
      </div>
      {goal.milestones.length ? (
        <ul className="mt-5 space-y-1.5">
          {goal.milestones.map((m, i) => (
            <li key={i} className="flex items-center gap-2 text-sm">
              <button
                type="button"
                onClick={() => save.mutate({ params: { id: goal.id }, body: { ...goal, milestones: goal.milestones.map((x, j) => (j === i ? { ...x, done: !x.done } : x)) } })}
                aria-pressed={m.done}
                aria-label={t("goals.milestoneDone", { title: m.title })}
                className="rounded-full"
              >
                {m.done ? <CheckCircle2 className="size-4 text-success-text" aria-hidden="true" /> : <Circle className="size-4 text-ink-3" aria-hidden="true" />}
              </button>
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
  const [editing, setEditing] = useState<Goal | "new" | null>(null);
  const list = [...(goals.data ?? [])].sort((a, b) => Number(b.status === "active") - Number(a.status === "active"));
  return (
    <Page>
      <PageHeader
        title={t("goals.title")}
        description={t("goals.description")}
        actions={
          <Button variant="primary" onClick={() => setEditing("new")}>
            <Plus aria-hidden="true" />
            {t("goals.new")}
          </Button>
        }
      />
      {goals.isError ? <ErrorState error={goals.error} onRetry={() => void goals.refetch()} /> : null}
      {goals.isLoading ? <LoadingRows rows={3} /> : null}
      {goals.data && !list.length ? <EmptyState icon={Target} title={t("goals.empty")} body={t("goals.emptyBody")} /> : null}
      <div className="space-y-5">
        {list.map((g) => (
          <GoalCard key={g.id} goal={g} onEdit={() => setEditing(g)} />
        ))}
      </div>
      {editing ? <GoalDialog {...(editing === "new" ? {} : { goal: editing })} onClose={() => setEditing(null)} /> : null}
    </Page>
  );
}
