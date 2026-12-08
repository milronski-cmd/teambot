import { useState } from "react";
import { AlertTriangle, BookOpen, Download, Lightbulb, Newspaper, Pin, Search, ShieldAlert } from "lucide-react";
import type { SkillMeta, SkillScanReport, SkillStats } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { cn } from "../lib/cn.ts";
import { webHref } from "../lib/web-href.ts";
import { EmptyState, ErrorState, LoadingRows, PageHeader, Section, TrustBadge } from "../components/common.tsx";
import { Markdown } from "../components/markdown.tsx";
import { Badge, type BadgeTone } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogContent } from "../components/ui/dialog.tsx";
import { Input, Label, NativeSelect } from "../components/ui/input.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs.tsx";
import { toast } from "../components/toaster.tsx";
import type { SkillAction } from "../api/actions.ts";
import { LearningItem } from "./inbox.tsx";

const STATUS_TONE: Record<SkillMeta["status"], BadgeTone> = { active: "success", shadow: "accent", quarantine: "warning", disabled: "neutral", archived: "neutral" };
const WEEK_MS = 7 * 24 * 3600 * 1000;

function problems(stats?: SkillStats): number {
  if (!stats) return 0;
  return (stats.feedback["did-not-work"] ?? 0) + (stats.feedback.outdated ?? 0) + (stats.feedback.bad ?? 0);
}

function SkillSheet({ id, onClose }: { id: string; onClose: () => void }) {
  const { t, fmt } = useI18n();
  const q = useApiQuery("skill", { params: { id } });
  const act = useApiMutation("skillAction", {
    invalidate: ["skills", "skill"],
    onSuccess: (m) => toast({ title: t("skills.updated", { name: m.name }), tone: "success" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const run = (action: SkillAction) => act.mutate({ params: { id, action } });
  const meta = q.data?.meta;
  return (
    <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent side="right" title={meta?.name ?? id} description={meta?.description} closeLabel={t("common.close")}>
        <div className="space-y-5 px-5 py-4">
          {q.isLoading ? <LoadingRows /> : null}
          {q.isError ? <ErrorState error={q.error} onRetry={() => void q.refetch()} /> : null}
          {meta ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone={STATUS_TONE[meta.status]}>{t(`skillStatus.${meta.status}`)}</Badge>
                <TrustBadge trust={meta.trust} />
                <Badge tone="outline">v{meta.version}</Badge>
                <Badge tone="outline">{t(`skillSource.${meta.source.kind === "skills.sh" ? "skills-sh" : meta.source.kind}`)}</Badge>
                {meta.pinned ? (
                  <Badge tone="neutral">
                    <Pin aria-hidden="true" />
                    {t("skills.pinned")}
                  </Badge>
                ) : null}
              </div>
              {meta.requiredForTaskTypes.length ? <p className="text-[13px] text-ink-2">{t("skills.requiredFor", { types: meta.requiredForTaskTypes.join(", ") })}</p> : null}
              {meta.source.pin ? <p className="font-mono text-xs text-ink-3">{t("skills.pinnedTo", { pin: meta.source.pin })}</p> : null}
              {q.data?.stats ? (
                <p className="text-[13px] text-ink-2">
                  {t("skills.usage", { loads: q.data.stats.loads, ok: q.data.stats.runsSucceeded, failed: q.data.stats.runsFailed })}
                  {q.data.stats.lastUsedAt ? ` · ${t("skills.lastUsed", { when: fmt.relative(q.data.stats.lastUsedAt) })}` : ""}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                {meta.pinned ? <Button size="sm" onClick={() => run("unpin")}>{t("skills.unpin")}</Button> : <Button size="sm" onClick={() => run("pin")}>{t("skills.pin")}</Button>}
                {meta.status === "disabled" || meta.status === "quarantine" ? (
                  <Button size="sm" onClick={() => run("enable")}>{t("skills.enable")}</Button>
                ) : (
                  <Button size="sm" onClick={() => run("disable")}>{t("skills.disable")}</Button>
                )}
                {meta.status === "shadow" ? <Button size="sm" variant="primary" onClick={() => run("promote")}>{t("skills.promote")}</Button> : null}
              </div>
              <div className="rounded-xl border border-line p-4">
                <Markdown text={q.data!.body.replace(/^---[\s\S]*?---\s*/, "")} />
              </div>
            </>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function InstallDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const [kind, setKind] = useState<"github" | "url" | "file">("github");
  const [ref, setRef] = useState("");
  const [scan, setScan] = useState<SkillScanReport | null>(null);
  const install = useApiMutation("installSkill", {
    invalidate: ["skills"],
    onSuccess: (r) => setScan(r.scan),
    onError: (err) => toast({ title: t("skills.installFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  return (
    <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent title={t("skills.install")} description={t("skills.installHelp")} closeLabel={t("common.close")}>
        <form
          className="space-y-4 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (ref.trim()) install.mutate({ body: { kind, ref: ref.trim() } });
          }}
        >
          <div className="grid gap-3 sm:grid-cols-[140px_1fr]">
            <div className="space-y-1.5">
              <Label htmlFor="skill-kind">{t("skills.sourceKind")}</Label>
              <NativeSelect id="skill-kind" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}>
                <option value="github">GitHub</option>
                <option value="url">URL</option>
                <option value="file">{t("skills.file")}</option>
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="skill-ref">{t("skills.ref")}</Label>
              <Input id="skill-ref" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="owner/repo/skills/name" />
            </div>
          </div>
          {scan ? (
            <div role="status" className={cn("rounded-lg border p-3", scan.verdict === "block" ? "border-danger bg-danger-soft" : scan.verdict === "warn" ? "border-warning bg-warning-soft" : "border-success bg-success-soft")}>
              <p className="flex items-center gap-2 text-sm font-medium text-ink">
                <ShieldAlert className="size-4" aria-hidden="true" />
                {t(`scanVerdict.${scan.verdict}`)}
              </p>
              <ul className="mt-2 space-y-1">
                {scan.findings.map((f, i) => (
                  <li key={i} className="text-[13px] text-ink-2">
                    <span className="font-medium">{t(`scanRule.${f.rule}`)}</span> · <span className="font-mono text-xs">{f.file}{f.line ? `:${f.line}` : ""}</span>
                    <code className="mt-0.5 block font-mono text-xs text-ink-3">{f.excerpt}</code>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button onClick={onClose}>{scan ? t("common.close") : t("common.cancel")}</Button>
            {!scan ? (
              <Button type="submit" variant="primary" disabled={!ref.trim() || install.isPending}>
                <Download aria-hidden="true" />
                {t("skills.scanAndInstall")}
              </Button>
            ) : null}
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function SkillsTab() {
  const { t, fmt } = useI18n();
  const skills = useApiQuery("skills");
  const [open, setOpen] = useState<string | null>(null);
  if (skills.isLoading) return <LoadingRows rows={5} />;
  if (skills.isError) return <ErrorState error={skills.error} onRetry={() => void skills.refetch()} />;
  if (!skills.data?.length) return <EmptyState icon={BookOpen} title={t("skills.empty")} />;
  return (
    <>
      <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
        {skills.data.map(({ meta, stats }) => {
          const runs = stats ? stats.runsSucceeded + stats.runsFailed : 0;
          const bad = problems(stats);
          return (
            <li key={meta.id}>
              <button type="button" onClick={() => setOpen(meta.id)} className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3 text-start hover:bg-hover">
                <span className="min-w-0 flex-1 basis-64">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-ink">{meta.name}</span>
                    {meta.pinned ? <Pin className="size-3.5 text-ink-3" aria-label={t("skills.pinned")} /> : null}
                    {meta.status !== "active" ? <Badge tone={STATUS_TONE[meta.status]}>{t(`skillStatus.${meta.status}`)}</Badge> : null}
                  </span>
                  <span className="mt-0.5 block truncate text-[13px] text-ink-3">{meta.description}</span>
                </span>
                <TrustBadge trust={meta.trust} />
                <span className="w-28 text-end">
                  {runs ? (
                    <>
                      <span className="tabular block text-sm font-medium text-ink">{fmt.percent(stats!.runsSucceeded / runs)}</span>
                      <span className="block text-xs text-ink-3">{t("skills.runs", { count: runs })}</span>
                    </>
                  ) : (
                    <span className="text-xs text-ink-3">{t("skills.notUsed")}</span>
                  )}
                </span>
                <span className="w-40 text-end text-xs">
                  {bad ? (
                    <span className="inline-flex items-center gap-1 text-warning-text">
                      <AlertTriangle className="size-3.5" aria-hidden="true" />
                      {t("skills.problems", { count: bad })}
                    </span>
                  ) : stats?.feedback.worked ? (
                    <span className="text-ink-3">{t("skills.worked", { count: stats.feedback.worked })}</span>
                  ) : null}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {open ? <SkillSheet id={open} onClose={() => setOpen(null)} /> : null}
    </>
  );
}

function KnowledgeTab() {
  const { t, fmt } = useI18n();
  const [q, setQ] = useState("");
  const knowledge = useApiQuery("knowledge", { query: { q: q.trim() || undefined } });
  const watchers = useApiQuery("watchers");
  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_280px]">
      <div className="min-w-0 space-y-3">
        <div className="relative">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" aria-hidden="true" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("knowledge.search")} aria-label={t("knowledge.search")} className="ps-9" />
        </div>
        {knowledge.isLoading ? <LoadingRows rows={4} /> : null}
        {knowledge.isError ? <ErrorState error={knowledge.error} onRetry={() => void knowledge.refetch()} /> : null}
        {knowledge.data && !knowledge.data.length ? <EmptyState icon={Newspaper} title={t("knowledge.empty")} /> : null}
        <ul className="space-y-3">
          {knowledge.data?.map((k) => (
            <li key={k.id} className="rounded-xl border border-line bg-surface p-4">
              <div className="flex flex-wrap items-center gap-2">
                <TrustBadge trust={k.trust} />
                <Badge tone="outline">{t(`watcherKind.${k.sourceKind}`)}</Badge>
                {k.confirmations.length ? <span className="text-xs text-ink-3">{t("knowledge.confirmations", { count: k.confirmations.length })}</span> : null}
              </div>
              <a href={webHref(k.url)} target="_blank" rel="noreferrer noopener" className="mt-2 block text-sm font-medium text-ink hover:text-accent-text hover:underline">
                {k.title}
              </a>
              <p className="mt-1 text-[13px] text-ink-2">{k.summary}</p>
              <p className="mt-1.5 text-xs text-ink-3">{t("knowledge.fetched", { when: fmt.relative(k.fetchedAt) })}</p>
            </li>
          ))}
        </ul>
      </div>
      <Section title={t("knowledge.watchers")} id="watchers">
        <ul className="space-y-2">
          {watchers.data?.map((w) => (
            <li key={w.id} className="rounded-lg border border-line px-3 py-2">
              <p className="text-[13px] text-ink">{w.target}</p>
              <p className="text-xs text-ink-3">
                {t(`watcherKind.${w.kind}`)}
                {w.lastRunAt ? ` · ${fmt.relative(w.lastRunAt)}` : ""}
                {!w.enabled ? ` · ${t("knowledge.off")}` : ""}
              </p>
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

function WeekTab() {
  const { t } = useI18n();
  const learning = useApiQuery("learning");
  const knowledge = useApiQuery("knowledge", { query: {} });
  const since = Date.now() - WEEK_MS;
  const learned = learning.data?.filter((l) => Date.parse(l.createdAt) >= since) ?? [];
  const read = knowledge.data?.filter((k) => Date.parse(k.fetchedAt) >= since) ?? [];
  if (learning.isLoading || knowledge.isLoading) return <LoadingRows rows={3} />;
  const failed = learning.isError ? learning : knowledge.isError ? knowledge : undefined;
  if (failed) return <ErrorState error={failed.error} onRetry={() => void failed.refetch()} />;
  if (!learned.length && !read.length) return <EmptyState icon={Lightbulb} title={t("week.empty")} body={t("week.emptyBody")} />;
  return (
    <div className="space-y-8">
      {learned.length ? (
        <Section title={t("week.learned", { count: learned.length })} id="week-learned">
          <div className="space-y-3">
            {learned.map((p) => (
              <LearningItem key={p.id} p={p} />
            ))}
          </div>
        </Section>
      ) : null}
      {read.length ? (
        <Section title={t("week.read", { count: read.length })} id="week-read">
          <ul className="space-y-2">
            {read.map((k) => (
              <li key={k.id} className="flex items-center gap-2 text-[13px]">
                <TrustBadge trust={k.trust} />
                <a href={webHref(k.url)} target="_blank" rel="noreferrer noopener" className="text-ink hover:underline">
                  {k.title}
                </a>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </div>
  );
}

export function SkillsScreen() {
  const { t } = useI18n();
  const [installing, setInstalling] = useState(false);
  return (
    <Page>
      <PageHeader
        title={t("skills.title")}
        description={t("skills.description")}
        actions={
          <Button onClick={() => setInstalling(true)}>
            <Download aria-hidden="true" />
            {t("skills.install")}
          </Button>
        }
      />
      <Tabs defaultValue="skills">
        <TabsList>
          <TabsTrigger value="skills">{t("skills.tabSkills")}</TabsTrigger>
          <TabsTrigger value="knowledge">{t("skills.tabKnowledge")}</TabsTrigger>
          <TabsTrigger value="week">{t("skills.tabWeek")}</TabsTrigger>
        </TabsList>
        <TabsContent value="skills">
          <SkillsTab />
        </TabsContent>
        <TabsContent value="knowledge">
          <KnowledgeTab />
        </TabsContent>
        <TabsContent value="week">
          <WeekTab />
        </TabsContent>
      </Tabs>
      {installing ? <InstallDialog onClose={() => setInstalling(false)} /> : null}
    </Page>
  );
}
