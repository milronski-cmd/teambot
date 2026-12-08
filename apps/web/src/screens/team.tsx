import { useMemo, useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Background, Controls, Handle, Position, ReactFlow, type Node, type NodeProps } from "@xyflow/react";
import { LayoutList, MessageSquare, Network, Sparkles, UserPlus } from "lucide-react";
import type { AgentDefinition, AgentStatus } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { cn } from "../lib/cn.ts";
import { orgLayout } from "../lib/org-layout.ts";
import { AgentAvatar, AgentStateLabel, EmptyState, ErrorState, LoadingRows, OutcomeBadge, PageHeader, SourceLine, TaskStatusBadge, TrustBadge } from "../components/common.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogContent } from "../components/ui/dialog.tsx";
import { Input, Label, NativeSelect, Textarea } from "../components/ui/input.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs.tsx";
import { toast } from "../components/toaster.tsx";
import { describeTrigger } from "./routines.tsx";

type AgentNodeData = { agent: AgentDefinition; status: AgentStatus; onOpen: (id: string) => void };
type AgentNode = Node<AgentNodeData, "agent">;

function AgentNodeView({ data }: NodeProps<AgentNode>) {
  const { agent, status, onOpen } = data;
  return (
    <>
      <Handle type="target" position={Position.Top} className="!size-1 !min-h-0 !min-w-0 !border-0 !bg-transparent" />
      <button
        type="button"
        onClick={() => onOpen(agent.id)}
        className={cn(
          "nodrag w-[208px] rounded-xl border bg-surface p-3 text-start transition-colors hover:border-line-strong",
          status.state === "working" ? "border-accent/50" : "border-line",
        )}
      >
        <span className="flex items-center gap-2.5">
          <AgentAvatar agent={agent} />
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold text-ink">{agent.name}</span>
            <span className="block truncate text-xs text-ink-3">{agent.role}</span>
          </span>
        </span>
        <AgentStateLabel state={status.state} className="mt-2.5 text-xs" />
        {status.detail ? <span className="mt-0.5 block truncate text-xs text-ink-3">{status.detail}</span> : null}
      </button>
      <Handle type="source" position={Position.Bottom} className="!size-1 !min-h-0 !min-w-0 !border-0 !bg-transparent" />
    </>
  );
}

const nodeTypes = { agent: AgentNodeView };

function OrgChart({ items, onOpen }: { items: { agent: AgentDefinition; status: AgentStatus }[]; onOpen: (id: string) => void }) {
  const { t } = useI18n();
  const { nodes, edges } = useMemo(() => {
    const layout = orgLayout(items.map((x) => x.agent));
    const nodes: AgentNode[] = items.map(({ agent, status }) => {
      const p = layout.positions.get(agent.id) ?? { x: 0, y: 0 };
      return { id: agent.id, type: "agent", position: { x: p.x, y: p.y }, data: { agent, status, onOpen }, draggable: false, selectable: false };
    });
    const edges = layout.edges.map((e) => ({ id: `${e.source}-${e.target}`, source: e.source, target: e.target, type: "smoothstep" }));
    return { nodes, edges };
  }, [items, onOpen]);
  return (
    <div className="h-[560px] overflow-hidden rounded-xl border border-line bg-sunken" role="figure" aria-label={t("team.orgChart")}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        fitView
        fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
        nodesDraggable={false}
        nodesConnectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        elementsSelectable={false}
        minZoom={0.3}
        maxZoom={1.5}
        proOptions={{ hideAttribution: true }}
      >
        <Background gap={24} size={1} color="var(--line)" />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
    </div>
  );
}

function AgentTable({ items, onOpen }: { items: { agent: AgentDefinition; status: AgentStatus }[]; onOpen: (id: string) => void }) {
  const { t, fmt } = useI18n();
  return (
    <div className="overflow-x-auto rounded-xl border border-line bg-surface">
      <table className="w-full text-[13px]">
        <thead>
          <tr className="border-b border-line text-start text-ink-3">
            <th scope="col" className="px-4 py-2.5 text-start font-medium">{t("team.colAgent")}</th>
            <th scope="col" className="px-4 py-2.5 text-start font-medium">{t("team.colStatus")}</th>
            <th scope="col" className="px-4 py-2.5 text-start font-medium">{t("team.colModel")}</th>
            <th scope="col" className="px-4 py-2.5 text-start font-medium">{t("team.colAutonomy")}</th>
            <th scope="col" className="px-4 py-2.5 text-end font-medium">{t("team.colSpent")}</th>
          </tr>
        </thead>
        <tbody>
          {items.map(({ agent, status }) => (
            <tr key={agent.id} className="border-b border-line last:border-0 hover:bg-hover">
              <td className="px-4 py-2.5">
                <button type="button" onClick={() => onOpen(agent.id)} className="flex items-center gap-2.5 text-start">
                  <AgentAvatar agent={agent} size="sm" />
                  <span>
                    <span className="block font-medium text-ink">{agent.name}</span>
                    <span className="block text-xs text-ink-3">{agent.role}</span>
                  </span>
                </button>
              </td>
              <td className="px-4 py-2.5">
                <AgentStateLabel state={status.state} />
                {status.detail ? <span className="block max-w-xs truncate text-xs text-ink-3">{status.detail}</span> : null}
              </td>
              <td className="px-4 py-2.5 font-mono text-xs text-ink-2">{agent.model.primary}</td>
              <td className="px-4 py-2.5 text-ink-2">{t(`autonomy.${agent.autonomy}`)}</td>
              <td className="tabular px-4 py-2.5 text-end text-ink-2">{fmt.money(status.spentTodayUsd)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[140px_1fr] gap-3 py-2 text-[13px]">
      <dt className="text-ink-3">{label}</dt>
      <dd className="min-w-0 text-ink">{children}</dd>
    </div>
  );
}

function ProfileTab({ agent, status, all }: { agent: AgentDefinition; status: AgentStatus; all: AgentDefinition[] }) {
  const { t, fmt } = useI18n();
  const navigate = useNavigate();
  const [autonomy, setAutonomy] = useState(String(agent.autonomy));
  const [budget, setBudget] = useState(agent.budget.usdPerDay?.toString() ?? "");
  const save = useApiMutation("saveAgent", {
    invalidate: ["listAgents", "today"],
    onSuccess: () => toast({ title: t("team.saved"), tone: "success" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const commit = (patch: Partial<AgentDefinition>) => save.mutate({ params: { id: agent.id }, body: { ...agent, ...patch } });
  const manager = all.find((a) => a.id === agent.reportsTo);
  const dirty = autonomy !== String(agent.autonomy) || budget !== (agent.budget.usdPerDay?.toString() ?? "");
  return (
    <div className="space-y-6">
      <p className="text-sm leading-relaxed text-ink-2">{agent.description || t("team.noDescription")}</p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" onClick={() => void navigate({ to: "/chat", search: { agent: agent.id } })}>
          <MessageSquare aria-hidden="true" />
          {t("team.startChat")}
        </Button>
      </div>
      <dl className="divide-y divide-line">
        <Field label={t("team.status")}>
          <AgentStateLabel state={status.state} /> {status.detail ? <span className="text-ink-3">· {status.detail}</span> : null}
        </Field>
        <Field label={t("team.reportsTo")}>{manager ? manager.name : t("team.nobody")}</Field>
        <Field label={t("team.model")}>
          <span className="font-mono text-xs">{agent.model.primary}</span>
          {agent.model.fallback.length ? <span className="block font-mono text-xs text-ink-3">{t("team.fallback")}: {agent.model.fallback.join(", ")}</span> : null}
        </Field>
        {agent.criticModel ? <Field label={t("team.critic")}><span className="font-mono text-xs">{agent.criticModel}</span></Field> : null}
        <Field label={t("team.spentToday")}>{fmt.money(status.spentTodayUsd)}</Field>
        <Field label={t("team.policy")}>
          <ul className="space-y-0.5">
            {Object.entries(agent.access.policy).map(([action, decision]) => (
              <li key={action} className="flex justify-between gap-3">
                <span className="text-ink-2">{t(`action.${action as keyof typeof agent.access.policy}`)}</span>
                <Badge tone={decision === "never" ? "danger" : decision === "always" ? "success" : "neutral"}>{t(`policy.${decision}`)}</Badge>
              </li>
            ))}
          </ul>
        </Field>
        <Field label={t("team.pc")}>{t(`pcAccess.${agent.access.pc}`)}</Field>
        {agent.access.logins.length ? <Field label={t("team.logins")}>{agent.access.logins.join(", ")}</Field> : null}
      </dl>
      <div className="space-y-4 rounded-xl border border-line p-4">
        <div className="flex items-center justify-between gap-3">
          <Label htmlFor="agent-enabled">{t("team.enabled")}</Label>
          <Switch id="agent-enabled" checked={agent.enabled} onCheckedChange={(v) => commit({ enabled: v })} disabled={save.isPending || agent.isChiefOfStaff} />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <Label htmlFor="agent-autonomy">{t("team.autonomy")}</Label>
            <NativeSelect id="agent-autonomy" value={autonomy} onChange={(e) => setAutonomy(e.target.value)}>
              {[0, 1, 2, 3].map((n) => (
                <option key={n} value={n}>
                  {t(`autonomy.${n as 0 | 1 | 2 | 3}`)}
                </option>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="agent-budget">{t("team.budgetPerDay")}</Label>
            <Input id="agent-budget" type="number" min={0} step={0.5} value={budget} onChange={(e) => setBudget(e.target.value)} />
          </div>
        </div>
        <p className="text-xs text-ink-3">{t(`autonomyHelp.${Number(autonomy) as 0 | 1 | 2 | 3}`)}</p>
        <Button
          size="sm"
          variant="primary"
          disabled={!dirty || save.isPending}
          onClick={() => {
            const b = { ...agent.budget };
            if (budget === "") delete b.usdPerDay;
            else b.usdPerDay = Number(budget);
            commit({ autonomy: Number(autonomy) as AgentDefinition["autonomy"], budget: b });
          }}
        >
          {t("common.save")}
        </Button>
      </div>
    </div>
  );
}

function SkillsTab({ agent }: { agent: AgentDefinition }) {
  const { t, fmt } = useI18n();
  const skills = useApiQuery("skills");
  if (skills.isLoading) return <LoadingRows />;
  if (skills.isError) return <ErrorState error={skills.error} onRetry={() => void skills.refetch()} />;
  if (!agent.skills.length) return <EmptyState title={t("team.noSkills")} />;
  return (
    <ul className="divide-y divide-line">
      {agent.skills.map((id) => {
        const s = skills.data?.find((x) => x.meta.id === id);
        const st = s?.stats;
        const runs = st ? st.runsSucceeded + st.runsFailed : 0;
        return (
          <li key={id} className="flex items-center justify-between gap-3 py-2.5">
            <span className="min-w-0">
              <span className="block text-sm text-ink">{s?.meta.name ?? id}</span>
              <span className="block text-xs text-ink-3">{s ? `v${s.meta.version}` : t("team.skillMissing")}</span>
            </span>
            <span className="flex items-center gap-2">
              {s ? <TrustBadge trust={s.meta.trust} /> : null}
              {runs ? <span className="tabular text-xs text-ink-2">{t("skills.successRate", { rate: fmt.percent(st!.runsSucceeded / runs) })}</span> : null}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function MemoryTab({ agent }: { agent: AgentDefinition }) {
  const { t } = useI18n();
  const hits = useApiQuery("memorySearch", { body: { query: "", agentId: agent.id, limit: 20, includeExpired: false } });
  if (hits.isLoading) return <LoadingRows />;
  if (hits.isError) return <ErrorState error={hits.error} onRetry={() => void hits.refetch()} />;
  if (!hits.data?.length) return <EmptyState title={t("memory.empty")} />;
  return (
    <ul className="space-y-2">
      {hits.data.map(({ item }) => (
        <li key={item.id} className="rounded-lg border border-line p-3">
          <div className="flex items-center gap-2">
            <Badge tone="outline">{t(`memoryKind.${item.kind}`)}</Badge>
            {item.title ? <span className="text-[13px] font-medium text-ink">{item.title}</span> : null}
          </div>
          <p className="mt-1 text-[13px] text-ink-2">{item.content}</p>
          <SourceLine source={item.source} className="mt-1" />
        </li>
      ))}
    </ul>
  );
}

function RoutinesTab({ agent }: { agent: AgentDefinition }) {
  const { t, locale } = useI18n();
  const routines = useApiQuery("routines");
  const mine = routines.data?.filter((r) => r.agentId === agent.id) ?? [];
  if (routines.isLoading) return <LoadingRows />;
  if (routines.isError) return <ErrorState error={routines.error} onRetry={() => void routines.refetch()} />;
  if (!mine.length) return <EmptyState title={t("routines.emptyAgent")} />;
  return (
    <ul className="divide-y divide-line">
      {mine.map((r) => (
        <li key={r.id} className="py-2.5">
          <p className="text-sm text-ink">{r.name}</p>
          <p className="text-xs text-ink-3">{describeTrigger(r.trigger, t, locale)}</p>
        </li>
      ))}
    </ul>
  );
}

function ResultsTab({ agent }: { agent: AgentDefinition }) {
  const { t, fmt } = useI18n();
  const navigate = useNavigate();
  const tasks = useApiQuery("listTasks", { query: { agentId: agent.id } });
  if (tasks.isLoading) return <LoadingRows />;
  if (tasks.isError) return <ErrorState error={tasks.error} onRetry={() => void tasks.refetch()} />;
  if (!tasks.data?.length) return <EmptyState title={t("runs.empty")} />;
  return (
    <ul className="divide-y divide-line">
      {tasks.data.map((task) => (
        <li key={task.id}>
          <button type="button" onClick={() => void navigate({ to: "/runs", search: { task: task.id } })} className="w-full py-2.5 text-start hover:bg-hover">
            <span className="flex flex-wrap items-center gap-2">
              <span className="text-sm text-ink">{task.title}</span>
              {task.result ? <OutcomeBadge outcome={task.result.outcome} /> : <TaskStatusBadge status={task.status} />}
            </span>
            {task.result ? <span className="mt-0.5 block text-xs text-ink-2">{task.result.summary}</span> : null}
            <span className="block text-xs text-ink-3">{fmt.relative(task.updatedAt)}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function AgentSheet({ agentId, items, onClose }: { agentId: string; items: { agent: AgentDefinition; status: AgentStatus }[]; onClose: () => void }) {
  const { t } = useI18n();
  const item = items.find((x) => x.agent.id === agentId);
  return (
    <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent side="right" closeLabel={t("common.close")} title={item ? `${item.agent.name} · ${item.agent.role}` : t("team.unknownAgent")}>
        {item ? (
          <div className="px-5 py-4">
            <Tabs defaultValue="profile">
              <TabsList>
                <TabsTrigger value="profile">{t("team.tabProfile")}</TabsTrigger>
                <TabsTrigger value="skills">{t("team.tabSkills")}</TabsTrigger>
                <TabsTrigger value="memory">{t("team.tabMemory")}</TabsTrigger>
                <TabsTrigger value="routines">{t("team.tabRoutines")}</TabsTrigger>
                <TabsTrigger value="results">{t("team.tabResults")}</TabsTrigger>
              </TabsList>
              <TabsContent value="profile">
                <ProfileTab agent={item.agent} status={item.status} all={items.map((x) => x.agent)} />
              </TabsContent>
              <TabsContent value="skills">
                <SkillsTab agent={item.agent} />
              </TabsContent>
              <TabsContent value="memory">
                <MemoryTab agent={item.agent} />
              </TabsContent>
              <TabsContent value="routines">
                <RoutinesTab agent={item.agent} />
              </TabsContent>
              <TabsContent value="results">
                <ResultsTab agent={item.agent} />
              </TabsContent>
            </Tabs>
          </div>
        ) : (
          <p className="p-5 text-sm text-ink-3">{t("team.unknownAgent")}</p>
        )}
      </DialogContent>
    </Dialog>
  );
}

function CreateAgentDialog({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const { t } = useI18n();
  const templates = useApiQuery("templates");
  const [description, setDescription] = useState("");
  const [draft, setDraft] = useState<AgentDefinition | null>(null);
  const draftM = useApiMutation("draftAgent", {
    onSuccess: (a) => setDraft(a),
    onError: (err) => toast({ title: t("team.draftFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const save = useApiMutation("saveAgent", {
    invalidate: ["listAgents", "today"],
    onSuccess: (a) => {
      toast({ title: t("team.created", { name: a.name }), tone: "success" });
      onCreated(a.id);
    },
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  return (
    <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent title={t("team.newAgent")} description={draft ? t("team.reviewDraft") : t("team.describeHelp")} closeLabel={t("common.close")} className="max-w-xl">
        {!draft ? (
          <form
            className="space-y-4 p-5"
            onSubmit={(e) => {
              e.preventDefault();
              if (description.trim()) draftM.mutate({ body: { description: description.trim() } });
            }}
          >
            <div className="space-y-1.5">
              <Label htmlFor="agent-description">{t("team.describe")}</Label>
              <Textarea id="agent-description" value={description} onChange={(e) => setDescription(e.target.value)} rows={4} placeholder={t("team.describePlaceholder")} autoFocus />
            </div>
            {templates.data?.length ? (
              <div>
                <p className="mb-2 text-xs text-ink-3">{t("team.orTemplate")}</p>
                <div className="flex flex-wrap gap-2">
                  {templates.data.map((tpl) => (
                    <button
                      key={tpl.slug}
                      type="button"
                      onClick={() => setDescription(`${tpl.name}: ${tpl.description}`)}
                      className="rounded-full border border-line px-3 py-1 text-[13px] text-ink-2 hover:border-line-strong hover:text-ink"
                    >
                      {tpl.name}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
            <div className="flex justify-end">
              <Button type="submit" variant="primary" disabled={!description.trim() || draftM.isPending}>
                <Sparkles aria-hidden="true" />
                {draftM.isPending ? t("team.drafting") : t("team.makeDraft")}
              </Button>
            </div>
          </form>
        ) : (
          <form
            className="space-y-4 p-5"
            onSubmit={(e) => {
              e.preventDefault();
              save.mutate({ params: { id: draft.id }, body: draft });
            }}
          >
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="draft-name">{t("team.name")}</Label>
                <Input id="draft-name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} required />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="draft-role">{t("team.role")}</Label>
                <Input id="draft-role" value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value })} required />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="draft-desc">{t("team.fieldDescription")}</Label>
              <Textarea id="draft-desc" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} rows={3} />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="draft-autonomy">{t("team.autonomy")}</Label>
              <NativeSelect id="draft-autonomy" value={draft.autonomy} onChange={(e) => setDraft({ ...draft, autonomy: Number(e.target.value) as AgentDefinition["autonomy"] })}>
                {[0, 1, 2, 3].map((n) => (
                  <option key={n} value={n}>
                    {t(`autonomy.${n as 0 | 1 | 2 | 3}`)}
                  </option>
                ))}
              </NativeSelect>
            </div>
            <dl className="divide-y divide-line rounded-lg border border-line px-3">
              <Field label={t("team.model")}><span className="font-mono text-xs">{draft.model.primary}</span></Field>
              <Field label={t("team.tabSkills")}>{draft.skills.length ? draft.skills.join(", ") : t("team.noSkillsYet")}</Field>
            </dl>
            <div className="flex justify-between gap-2">
              <Button onClick={() => setDraft(null)}>{t("common.back")}</Button>
              <Button type="submit" variant="primary" disabled={save.isPending}>
                <UserPlus aria-hidden="true" />
                {t("team.create")}
              </Button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}

export function TeamScreen() {
  const { t } = useI18n();
  const search = useSearch({ from: "/team" });
  const navigate = useNavigate({ from: "/team" });
  const agents = useApiQuery("listAgents");
  const view = search.view ?? "chart";
  const items = agents.data ?? [];
  const open = useMemo(() => (id: string) => void navigate({ search: (s) => ({ ...s, agent: id }) }), [navigate]);

  return (
    <Page wide>
      <PageHeader
        title={t("team.title")}
        description={t("team.description")}
        actions={
          <>
            <div className="flex rounded-lg border border-line bg-surface p-0.5" role="group" aria-label={t("team.view")}>
              <button
                type="button"
                aria-pressed={view === "chart"}
                onClick={() => void navigate({ search: (s) => ({ ...s, view: "chart" }) })}
                className={cn("flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] text-ink-3", view === "chart" && "bg-hover text-ink")}
              >
                <Network className="size-4" aria-hidden="true" />
                {t("team.viewChart")}
              </button>
              <button
                type="button"
                aria-pressed={view === "list"}
                onClick={() => void navigate({ search: (s) => ({ ...s, view: "list" }) })}
                className={cn("flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] text-ink-3", view === "list" && "bg-hover text-ink")}
              >
                <LayoutList className="size-4" aria-hidden="true" />
                {t("team.viewList")}
              </button>
            </div>
            <Button variant="primary" onClick={() => void navigate({ search: (s) => ({ ...s, create: true }) })}>
              <UserPlus aria-hidden="true" />
              {t("team.newAgent")}
            </Button>
          </>
        }
      />
      {agents.isError ? <ErrorState error={agents.error} onRetry={() => void agents.refetch()} /> : null}
      {agents.isLoading ? <LoadingRows rows={4} /> : null}
      {agents.data && !items.length ? <EmptyState title={t("team.empty")} /> : null}
      {items.length ? (view === "chart" ? <OrgChart items={items} onOpen={open} /> : <AgentTable items={items} onOpen={open} />) : null}
      {search.agent ? <AgentSheet agentId={search.agent} items={items} onClose={() => void navigate({ search: (s) => ({ ...s, agent: undefined }) })} /> : null}
      {search.create ? (
        <CreateAgentDialog
          onClose={() => void navigate({ search: (s) => ({ ...s, create: undefined }) })}
          onCreated={(id) => void navigate({ search: (s) => ({ ...s, create: undefined, agent: id }) })}
        />
      ) : null}
    </Page>
  );
}
