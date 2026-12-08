import { useEffect, useState } from "react";
import { Brain, History, Pencil, Pin, Search, Trash2, Undo2 } from "lucide-react";
import { MemoryKind, type MemoryItem, type MemoryJournalEntry } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { cn } from "../lib/cn.ts";
import { EmptyState, ErrorState, LoadingRows, PageHeader, SourceLine, agentName } from "../components/common.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogContent } from "../components/ui/dialog.tsx";
import { Input, Label, Textarea } from "../components/ui/input.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs.tsx";
import { toast } from "../components/toaster.tsx";

function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

const KINDS = MemoryKind.options;

function ScopeLabel({ item }: { item: MemoryItem }) {
  const { t } = useI18n();
  const agents = useApiQuery("listAgents");
  const teams = useApiQuery("listTeams");
  const s = item.scope;
  if (s.level === "private") return <>{t("memoryScope.private", { name: agentName(agents.data, s.agentId) })}</>;
  if (s.level === "team") return <>{t("memoryScope.team", { name: teams.data?.find((x) => x.id === s.teamId)?.name ?? s.teamId ?? "" })}</>;
  return <>{t("memoryScope.global")}</>;
}

function MemoryCard({ item }: { item: MemoryItem }) {
  const { t, fmt } = useI18n();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(item.content);
  const [confirm, setConfirm] = useState(false);
  const save = useApiMutation("memorySave", {
    invalidate: ["memorySearch", "memoryJournal"],
    onSuccess: () => {
      setEditing(false);
      toast({ title: t("memory.saved"), tone: "success" });
    },
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const forget = useApiMutation("memoryForget", {
    invalidate: ["memorySearch", "memoryJournal"],
    onSuccess: () => toast({ title: t("memory.forgotten"), body: t("memory.forgottenBody"), tone: "info" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const expired = !!item.supersededBy || (item.validUntil !== undefined && Date.parse(item.validUntil) < Date.now());
  return (
    <article className={cn("rounded-xl border border-line bg-surface p-4", expired && "opacity-70")} aria-label={item.title ?? item.content.slice(0, 60)}>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="outline">{t(`memoryKind.${item.kind}`)}</Badge>
        <span className="text-xs text-ink-3">
          <ScopeLabel item={item} />
        </span>
        {item.pinned ? <Pin className="size-3.5 text-ink-3" aria-label={t("memory.pinned")} /> : null}
        {expired ? <Badge tone="neutral">{item.supersededBy ? t("memory.superseded") : t("memory.expired")}</Badge> : null}
        <span className="tabular ms-auto text-xs text-ink-3" title={t("memory.confidence")}>
          {t("memory.confidenceValue", { value: fmt.percent(item.confidence) })}
        </span>
      </div>
      {item.title ? <p className="mt-2 text-sm font-medium text-ink">{item.title}</p> : null}
      {editing ? (
        <form
          className="mt-2 space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate({ params: { id: item.id }, body: { ...item, content: draft } });
          }}
        >
          <Label htmlFor={`mem-${item.id}`} className="sr-only">{t("memory.content")}</Label>
          <Textarea id={`mem-${item.id}`} value={draft} onChange={(e) => setDraft(e.target.value)} rows={3} autoFocus />
          <div className="flex gap-2">
            <Button type="submit" size="sm" variant="primary" disabled={!draft.trim() || save.isPending}>{t("common.save")}</Button>
            <Button size="sm" onClick={() => { setEditing(false); setDraft(item.content); }}>{t("common.cancel")}</Button>
          </div>
        </form>
      ) : (
        <p className="mt-1 text-sm leading-relaxed text-ink">{item.content}</p>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <SourceLine source={item.source} />
          {item.validFrom || item.validUntil ? (
            <p className="mt-0.5 text-xs text-ink-3">
              {t("memory.valid", { from: fmt.date(item.validFrom), until: item.validUntil ? fmt.date(item.validUntil) : t("memory.now") })}
            </p>
          ) : null}
        </div>
        {!editing ? (
          <div className="flex gap-1">
            <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
              <Pencil aria-hidden="true" />
              {t("memory.edit")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setConfirm(true)}>
              <Trash2 aria-hidden="true" />
              {t("memory.forget")}
            </Button>
          </div>
        ) : null}
      </div>
      {confirm ? (
        <Dialog open onOpenChange={setConfirm}>
          <DialogContent title={t("memory.forgetTitle")} description={t("memory.forgetBody")} closeLabel={t("common.close")}>
            <div className="space-y-4 p-5">
              <p className="rounded-lg bg-sunken px-3 py-2 text-sm text-ink">{item.content}</p>
              <div className="flex justify-end gap-2">
                <Button onClick={() => setConfirm(false)}>{t("common.cancel")}</Button>
                <Button
                  variant="danger"
                  onClick={() => {
                    setConfirm(false);
                    forget.mutate({ params: { id: item.id } });
                  }}
                >
                  {t("memory.forgetConfirm")}
                </Button>
              </div>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </article>
  );
}

function Browser() {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [kinds, setKinds] = useState<MemoryItem["kind"][]>([]);
  const [includeExpired, setIncludeExpired] = useState(false);
  const q = useDebounced(query.trim(), 250);
  const body = { query: q, limit: 50, includeExpired, ...(kinds.length ? { kinds } : {}) };
  const hits = useApiQuery("memorySearch", { body });
  const toggle = (k: MemoryItem["kind"]) => setKinds((cur) => (cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k]));
  return (
    <div className="space-y-4">
      <div className="relative">
        <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" aria-hidden="true" />
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("memory.search")} aria-label={t("memory.search")} className="h-10 ps-9" />
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1" role="group" aria-label={t("memory.kinds")}>
          {KINDS.map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={kinds.includes(k)}
              onClick={() => toggle(k)}
              className={cn("rounded-full border px-2.5 py-0.5 text-xs", kinds.includes(k) ? "border-accent bg-accent-soft text-accent-text" : "border-line text-ink-3 hover:text-ink")}
            >
              {t(`memoryKind.${k}`)}
            </button>
          ))}
        </div>
        <div className="ms-auto flex items-center gap-2">
          <Switch id="mem-expired" checked={includeExpired} onCheckedChange={setIncludeExpired} />
          <Label htmlFor="mem-expired" className="text-xs">{t("memory.includeExpired")}</Label>
        </div>
      </div>
      {hits.isError ? <ErrorState error={hits.error} onRetry={() => void hits.refetch()} /> : null}
      {hits.isLoading ? <LoadingRows rows={4} /> : null}
      {hits.data && !hits.data.length ? <EmptyState icon={Brain} title={q ? t("memory.noHits") : t("memory.empty")} /> : null}
      <div className="space-y-3">
        {hits.data?.map((h) => (
          <MemoryCard key={h.item.id} item={h.item} />
        ))}
      </div>
    </div>
  );
}

function JournalRow({ entry }: { entry: MemoryJournalEntry }) {
  const { t, fmt } = useI18n();
  const agents = useApiQuery("listAgents");
  const undo = useApiMutation("memoryUndo", {
    invalidate: ["memorySearch", "memoryJournal"],
    onSuccess: () => toast({ title: t("memory.undone"), tone: "success" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const actor = entry.actor === "user" ? t("common.you") : agentName(agents.data, entry.actor);
  return (
    <li className="flex flex-wrap items-start gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-[13px] text-ink">
          <span className="font-medium">{actor}</span> · {t(`journalOp.${entry.op}`)} · <span className="text-ink-3">{fmt.relative(entry.at)}</span>
        </p>
        {entry.before && entry.after && entry.before.content !== entry.after.content ? (
          <p className="mt-1 text-[13px]">
            <del className="text-ink-3">{entry.before.content}</del>
            <br />
            <ins className="text-ink no-underline">{entry.after.content}</ins>
          </p>
        ) : (
          <p className="mt-1 text-[13px] text-ink-2">{(entry.after ?? entry.before)?.content}</p>
        )}
      </div>
      {entry.undone ? (
        <Badge tone="neutral">{t("memory.undoneBadge")}</Badge>
      ) : (
        <Button size="sm" variant="ghost" onClick={() => undo.mutate({ params: { id: entry.id } })} disabled={undo.isPending}>
          <Undo2 aria-hidden="true" />
          {t("memory.undo")}
        </Button>
      )}
    </li>
  );
}

function Journal() {
  const { t } = useI18n();
  const journal = useApiQuery("memoryJournal");
  if (journal.isLoading) return <LoadingRows rows={4} />;
  if (journal.isError) return <ErrorState error={journal.error} onRetry={() => void journal.refetch()} />;
  if (!journal.data?.length) return <EmptyState icon={History} title={t("memory.journalEmpty")} />;
  return (
    <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
      {journal.data.map((e) => (
        <JournalRow key={e.id} entry={e} />
      ))}
    </ul>
  );
}

export function MemoryScreen() {
  const { t } = useI18n();
  return (
    <Page>
      <PageHeader title={t("memory.title")} description={t("memory.description")} />
      <Tabs defaultValue="browse">
        <TabsList>
          <TabsTrigger value="browse">
            <Brain aria-hidden="true" />
            {t("memory.tabBrowse")}
          </TabsTrigger>
          <TabsTrigger value="journal">
            <History aria-hidden="true" />
            {t("memory.tabJournal")}
          </TabsTrigger>
        </TabsList>
        <TabsContent value="browse">
          <Browser />
        </TabsContent>
        <TabsContent value="journal">
          <Journal />
        </TabsContent>
      </Tabs>
    </Page>
  );
}
