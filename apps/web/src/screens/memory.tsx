import { useState } from "react";
import { Brain, CircleHelp, History, Layers, Pencil, Pin, Plus, Search, Trash2, Undo2 } from "lucide-react";
import { MemoryKind, newId, type MemoryItem, type MemoryJournalEntry, type MemoryScope } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { cn } from "../lib/cn.ts";
import { EmptyState, ErrorState, LoadingRows, PageHeader, SourceLine, agentName } from "../components/common.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogContent } from "../components/ui/dialog.tsx";
import { Input, Label, NativeSelect, Textarea } from "../components/ui/input.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs.tsx";
import { toast } from "../components/toaster.tsx";
import { useDebounced } from "../lib/use-debounced.ts";

const KINDS = MemoryKind.options;
const MEMORY_KEYS = ["memorySearch", "memoryJournal", "memoryHistory", "memoryItem"] as const;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Scope picker value: "global", "team:<id>" or "private:<agentId>". */
function scopeValue(s: MemoryScope): string {
  return s.level === "global" ? "global" : s.level === "team" ? `team:${s.teamId ?? ""}` : `private:${s.agentId ?? ""}`;
}
function scopeFrom(v: string): MemoryScope {
  const [level, id] = v.split(":");
  if (level === "team" && id) return { level: "team", teamId: id };
  if (level === "private" && id) return { level: "private", agentId: id };
  return { level: "global" };
}

function ScopeSelect({ id, value, onChange }: { id: string; value: MemoryScope; onChange: (s: MemoryScope) => void }) {
  const { t } = useI18n();
  const agents = useApiQuery("listAgents");
  const teams = useApiQuery("listTeams");
  return (
    <NativeSelect id={id} value={scopeValue(value)} onChange={(e) => onChange(scopeFrom(e.target.value))}>
      <option value="global">{t("memoryScope.global")}</option>
      {teams.data?.map((tm) => <option key={tm.id} value={`team:${tm.id}`}>{t("memoryScope.team", { name: tm.name })}</option>)}
      {agents.data?.map(({ agent }) => <option key={agent.id} value={`private:${agent.id}`}>{t("memoryScope.private", { name: agent.name })}</option>)}
    </NativeSelect>
  );
}

/** "Remember this": a fact the user adds by hand (source user, confidence 1). */
function AddFactDialog({ onClose }: { onClose: () => void }) {
  const { t } = useI18n();
  const [kind, setKind] = useState<MemoryItem["kind"]>("fact");
  const [scope, setScope] = useState<MemoryScope>({ level: "global" });
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [pinned, setPinned] = useState(false);
  const save = useApiMutation("memorySave", {
    invalidate: [...MEMORY_KEYS],
    onSuccess: () => {
      toast({ title: t("memory.added"), tone: "success" });
      onClose();
    },
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
  return (
    <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent title={t("memory.addTitle")} description={t("memory.addBody")} closeLabel={t("common.close")}>
        <form
          className="space-y-4 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            const now = new Date().toISOString();
            const id = newId("mem");
            const item: MemoryItem = {
              id, kind, scope, content: content.trim(), ...(title.trim() ? { title: title.trim() } : {}),
              source: { kind: "user", at: now }, confidence: 1, entityIds: [], tags: [], pinned, createdAt: now, updatedAt: now,
            };
            save.mutate({ params: { id }, body: item });
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="m-kind">{t("memory.kind")}</Label>
              <NativeSelect id="m-kind" value={kind} onChange={(e) => setKind(e.target.value as MemoryItem["kind"])}>
                {KINDS.map((k) => <option key={k} value={k}>{t(`memoryKind.${k}`)}</option>)}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="m-scope">{t("memory.scope")}</Label>
              <ScopeSelect id="m-scope" value={scope} onChange={setScope} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="m-title">{t("memory.titleField")} ({t("common.optional")})</Label>
            <Input id="m-title" value={title} onChange={(e) => setTitle(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="m-content">{t("memory.content")}</Label>
            <Textarea id="m-content" value={content} onChange={(e) => setContent(e.target.value)} rows={3} required />
          </div>
          <label className="flex items-center justify-between gap-2 text-sm text-ink-2">
            {t("memory.pinField")}
            <Switch checked={pinned} onCheckedChange={setPinned} aria-label={t("memory.pinField")} />
          </label>
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={onClose}>{t("common.cancel")}</Button>
            <Button type="submit" variant="primary" disabled={!content.trim() || save.isPending}>{t("common.save")}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** "Why do I know this?": every journal entry of one item, oldest first. */
function HistoryDialog({ item, onClose }: { item: MemoryItem; onClose: () => void }) {
  const { t, fmt } = useI18n();
  const agents = useApiQuery("listAgents");
  const history = useApiQuery("memoryHistory", { params: { id: item.id } });
  return (
    <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent side="right" title={t("memory.historyTitle")} description={item.title ?? item.content.slice(0, 80)} closeLabel={t("common.close")}>
        <div className="space-y-3 px-5 py-4">
          <SourceLine source={item.source} />
          {history.isLoading ? <LoadingRows rows={3} /> : null}
          {history.isError ? <ErrorState error={history.error} onRetry={() => void history.refetch()} /> : null}
          {history.data && !history.data.length ? <p className="text-sm text-ink-3">{t("memory.historyEmpty")}</p> : null}
          <ol className="space-y-2">
            {history.data?.map((e) => (
              <li key={e.id} className="rounded-lg border border-line px-3 py-2">
                <p className="text-xs text-ink-3">
                  <span className="font-medium text-ink-2">{actorName(e.actor, agents.data, t("common.you"), t("memory.system"))}</span> · {t(`journalOp.${e.op}`)} · {fmt.dateTime(e.at)}
                  {e.undone ? ` · ${t("memory.undoneBadge")}` : ""}
                </p>
                <p className="mt-1 text-sm text-ink-2">{(e.after ?? e.before)?.content}</p>
              </li>
            ))}
          </ol>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function actorName(actor: string, agents: Parameters<typeof agentName>[0], you: string, system: string): string {
  if (actor === "user") return you;
  if (actor.startsWith("system")) return system;
  return agentName(agents, actor.replace(/^agent:/, ""));
}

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
  const [scope, setScope] = useState<MemoryScope>(item.scope);
  const [confirm, setConfirm] = useState(false);
  const [history, setHistory] = useState(false);
  const save = useApiMutation("memorySave", {
    invalidate: [...MEMORY_KEYS],
    onSuccess: () => {
      setEditing(false);
      toast({ title: t("memory.saved"), tone: "success" });
    },
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const forget = useApiMutation("memoryForget", {
    invalidate: [...MEMORY_KEYS],
    onSuccess: () => toast({ title: t("memory.forgotten"), body: t("memory.forgottenBody"), tone: "info" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const expired = !!item.supersededBy || (item.validUntil !== undefined && Date.parse(item.validUntil) < Date.now());
  return (
    <article className={cn("rounded-xl border border-line bg-surface p-4 shadow-raised", expired && "opacity-70")} aria-label={item.title ?? item.content.slice(0, 60)}>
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
      {item.title ? <p className="mt-2 text-base font-medium text-ink">{item.title}</p> : null}
      {editing ? (
        <form
          className="mt-2 space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate({ params: { id: item.id }, body: { ...item, content: draft, scope } });
          }}
        >
          <Label htmlFor={`mem-${item.id}`} className="sr-only">{t("memory.content")}</Label>
          <Textarea id={`mem-${item.id}`} value={draft} onChange={(e) => setDraft(e.target.value)} rows={3} autoFocus />
          <div className="flex items-center gap-2">
            <Label htmlFor={`mem-scope-${item.id}`} className="text-xs">{t("memory.scope")}</Label>
            <ScopeSelect id={`mem-scope-${item.id}`} value={scope} onChange={setScope} />
          </div>
          <div className="flex gap-2">
            <Button type="submit" size="sm" variant="primary" disabled={!draft.trim() || save.isPending}>{t("common.save")}</Button>
            <Button size="sm" onClick={() => { setEditing(false); setDraft(item.content); setScope(item.scope); }}>{t("common.cancel")}</Button>
          </div>
        </form>
      ) : (
        <p className="mt-1 text-base leading-relaxed text-ink">{item.content}</p>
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
          <div className="flex items-center gap-1">
            <Button size="sm" variant="ghost" onClick={() => setHistory(true)}>
              <CircleHelp aria-hidden="true" />
              {t("memory.why")}
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              onClick={() => save.mutate({ params: { id: item.id }, body: { ...item, pinned: !item.pinned } })}
              aria-pressed={item.pinned}
              aria-label={item.pinned ? t("memory.unpin") : t("memory.pin")}
              title={item.pinned ? t("memory.unpin") : t("memory.pin")}
            >
              <Pin aria-hidden="true" />
            </Button>
            <Button size="icon-sm" variant="ghost" onClick={() => setEditing(true)} aria-label={t("memory.edit")} title={t("memory.edit")}>
              <Pencil aria-hidden="true" />
            </Button>
            <Button size="icon-sm" variant="ghost" onClick={() => setConfirm(true)} aria-label={t("memory.forget")} title={t("memory.forget")}>
              <Trash2 aria-hidden="true" />
            </Button>
          </div>
        ) : null}
      </div>
      {history ? <HistoryDialog item={item} onClose={() => setHistory(false)} /> : null}
      {confirm ? (
        <Dialog open onOpenChange={setConfirm}>
          <DialogContent title={t("memory.forgetTitle")} description={t("memory.forgetBody")} closeLabel={t("common.close")}>
            <div className="space-y-4 p-5">
              <p className="rounded-lg bg-sunken px-3 py-2 text-base text-ink">{item.content}</p>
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
  const [adding, setAdding] = useState(false);
  const q = useDebounced(query.trim(), 250);
  const body = { query: q, limit: 50, includeExpired, ...(kinds.length ? { kinds } : {}) };
  const hits = useApiQuery("memorySearch", { body });
  const toggle = (k: MemoryItem["kind"]) => setKinds((cur) => (cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k]));
  return (
    <div className="space-y-4">
      <div className="flex gap-2">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-ink-3" aria-hidden="true" />
          <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t("memory.search")} aria-label={t("memory.search")} className="h-10 ps-9" />
        </div>
        <Button variant="primary" className="h-10" onClick={() => setAdding(true)}>
          <Plus aria-hidden="true" />
          {t("memory.add")}
        </Button>
      </div>
      {adding ? <AddFactDialog onClose={() => setAdding(false)} /> : null}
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
    invalidate: [...MEMORY_KEYS],
    onSuccess: () => toast({ title: t("memory.undone"), tone: "success" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const actor = actorName(entry.actor, agents.data, t("common.you"), t("memory.system"));
  return (
    <li className="flex flex-wrap items-start gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-sm text-ink">
          <span className="font-medium">{actor}</span> · {t(`journalOp.${entry.op}`)} · <span className="text-ink-3">{fmt.relative(entry.at)}</span>
        </p>
        {entry.before && entry.after && entry.before.content !== entry.after.content ? (
          <p className="mt-1 text-sm">
            <del className="text-ink-3">{entry.before.content}</del>
            <br />
            <ins className="text-ink no-underline">{entry.after.content}</ins>
          </p>
        ) : entry.op === "forget" ? (
          <p className="mt-1 text-sm text-ink-3">{t("memory.forgottenEntry")}</p>
        ) : (
          <p className="mt-1 text-sm text-ink-2">{(entry.after ?? entry.before)?.content}</p>
        )}
      </div>
      {entry.undone ? (
        <Badge tone="neutral">{t("memory.undoneBadge")}</Badge>
      ) : entry.op === "forget" ? null : (
        <Button size="sm" variant="ghost" onClick={() => undo.mutate({ params: { id: entry.id } })} disabled={undo.isPending}>
          <Undo2 aria-hidden="true" />
          {t("memory.undo")}
        </Button>
      )}
    </li>
  );
}

/** Journal entries in order, with consecutive entries of one batch (e.g. a night of consolidation) grouped. */
export function groupJournal(entries: readonly MemoryJournalEntry[]): ({ batchId: string; entries: MemoryJournalEntry[] } | MemoryJournalEntry)[] {
  const out: ({ batchId: string; entries: MemoryJournalEntry[] } | MemoryJournalEntry)[] = [];
  const groups = new Map<string, { batchId: string; entries: MemoryJournalEntry[] }>();
  for (const e of entries) {
    if (!e.batchId) {
      out.push(e);
      continue;
    }
    let g = groups.get(e.batchId);
    if (!g) {
      g = { batchId: e.batchId, entries: [] };
      groups.set(e.batchId, g);
      out.push(g);
    }
    g.entries.push(e);
  }
  return out;
}

function BatchGroup({ batchId, entries }: { batchId: string; entries: MemoryJournalEntry[] }) {
  const { t, fmt } = useI18n();
  const open = entries.filter((e) => !e.undone).length;
  const undo = useApiMutation("memoryUndoBatch", {
    invalidate: [...MEMORY_KEYS],
    onSuccess: (r) =>
      toast({
        title: t("memory.batchUndone", { count: r.undone }),
        ...(r.failed.length ? { body: t("memory.batchFailed", { count: r.failed.length }) } : {}),
        tone: r.failed.length ? "warning" : "success",
      }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
  return (
    <li className="bg-sunken/50">
      <div className="flex flex-wrap items-center gap-3 px-4 py-2.5">
        <Layers className="size-4 text-ink-3" aria-hidden="true" />
        <p className="flex-1 text-sm text-ink-2">
          {t("memory.batch", { count: entries.length })} · <span className="text-ink-3">{fmt.relative(entries[0]!.at)}</span>
        </p>
        {open ? (
          <Button size="sm" onClick={() => undo.mutate({ params: { id: batchId } })} disabled={undo.isPending}>
            <Undo2 aria-hidden="true" />
            {t("memory.undoBatch")}
          </Button>
        ) : (
          <Badge tone="neutral">{t("memory.undoneBadge")}</Badge>
        )}
      </div>
      <ul className="divide-y divide-line border-t border-line ps-6">
        {entries.map((e) => <JournalRow key={e.id} entry={e} />)}
      </ul>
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
      {groupJournal(journal.data).map((g) => ("entries" in g ? <BatchGroup key={`b-${g.batchId}`} batchId={g.batchId} entries={g.entries} /> : <JournalRow key={g.id} entry={g} />))}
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
