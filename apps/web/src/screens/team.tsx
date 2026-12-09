import { useEffect, useMemo, useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Background, Controls, Handle, Position, ReactFlow, useNodesState, type Node, type NodeProps } from "@xyflow/react";
import { GripVertical, LayoutList, MessageSquare, Network, Package, Pencil, Plus, Sparkles, Trash2, UserPlus, Users } from "lucide-react";
import { loginUsableBy, newId, type AgentDefinition, type AgentStatus, type Team } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { cn } from "../lib/cn.ts";
import { canReportTo, orgLayout } from "../lib/org-layout.ts";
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
      {!agent.isChiefOfStaff ? (
        <span className="drag-handle absolute end-1.5 top-1.5 z-10 cursor-grab rounded p-0.5 text-ink-3 hover:bg-hover active:cursor-grabbing" aria-hidden="true">
          <GripVertical className="size-3.5" />
        </span>
      ) : null}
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

const NODE_W = 208;
const NODE_H = 96;

/** The agent whose card the dragged card was dropped on (most overlap), if any. */
export function dropTarget(dragged: { id: string; position: { x: number; y: number } }, others: { id: string; position: { x: number; y: number } }[]): string | undefined {
  let best: { id: string; area: number } | undefined;
  for (const o of others) {
    if (o.id === dragged.id) continue;
    const w = Math.min(dragged.position.x + NODE_W, o.position.x + NODE_W) - Math.max(dragged.position.x, o.position.x);
    const h = Math.min(dragged.position.y + NODE_H, o.position.y + NODE_H) - Math.max(dragged.position.y, o.position.y);
    if (w > 0 && h > 0 && (!best || w * h > best.area)) best = { id: o.id, area: w * h };
  }
  return best?.id;
}

/** Org chart; drag a card (by its grip) onto another to change who it reports to. The select in the profile does the same. */
function OrgChart({ items, onOpen }: { items: { agent: AgentDefinition; status: AgentStatus }[]; onOpen: (id: string) => void }) {
  const { t } = useI18n();
  const all = useMemo(() => items.map((x) => x.agent), [items]);
  const save = useApiMutation("saveAgent", {
    invalidate: ["listAgents", "today"],
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const layoutNodes = useMemo(() => {
    const layout = orgLayout(all);
    const nodes: AgentNode[] = items.map(({ agent, status }) => {
      const p = layout.positions.get(agent.id) ?? { x: 0, y: 0 };
      return { id: agent.id, type: "agent", position: { x: p.x, y: p.y }, data: { agent, status, onOpen }, draggable: !agent.isChiefOfStaff, dragHandle: ".drag-handle", selectable: false };
    });
    const edges = layout.edges.map((e) => ({ id: `${e.source}-${e.target}`, source: e.source, target: e.target, type: "smoothstep" }));
    return { nodes, edges };
  }, [items, all, onOpen]);
  const [nodes, setNodes, onNodesChange] = useNodesState<AgentNode>(layoutNodes.nodes);
  useEffect(() => setNodes(layoutNodes.nodes), [layoutNodes, setNodes]);
  const edges = layoutNodes.edges;
  return (
    <div className="h-[560px] overflow-hidden rounded-xl border border-line bg-sunken" role="figure" aria-label={t("team.orgChart")}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onNodeDragStop={(_e, node) => {
          const target = dropTarget(node, layoutNodes.nodes);
          setNodes(layoutNodes.nodes);
          const agent = all.find((a) => a.id === node.id);
          if (!target || !agent || target === agent.reportsTo) return;
          const manager = all.find((a) => a.id === target);
          if (!canReportTo(all, agent.id, target)) {
            toast({ title: t("team.cannotReport", { name: agent.name, manager: manager?.name ?? target }), tone: "warning" });
            return;
          }
          save.mutate(
            { params: { id: agent.id }, body: { ...agent, reportsTo: target } },
            { onSuccess: () => toast({ title: t("team.nowReports", { name: agent.name, manager: manager?.name ?? target }), tone: "success" }) },
          );
        }}
        fitView
        fitViewOptions={{ padding: 0.2, maxZoom: 1 }}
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
  const [tokens, setTokens] = useState(agent.budget.tokensPerDay?.toString() ?? "");
  const [turns, setTurns] = useState(agent.budget.turnsPerDay?.toString() ?? "");
  const save = useApiMutation("saveAgent", {
    invalidate: ["listAgents", "today"],
    onSuccess: () => toast({ title: t("team.saved"), tone: "success" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const commit = (patch: Partial<AgentDefinition>) => save.mutate({ params: { id: agent.id }, body: { ...agent, ...patch } });
  const logins = useApiQuery("logins");
  const usable = logins.data?.filter((l) => loginUsableBy(l, agent)) ?? [];
  const managers = all.filter((a) => a.id !== agent.id && canReportTo(all, agent.id, a.id));
  const dirty =
    autonomy !== String(agent.autonomy) ||
    budget !== (agent.budget.usdPerDay?.toString() ?? "") ||
    tokens !== (agent.budget.tokensPerDay?.toString() ?? "") ||
    turns !== (agent.budget.turnsPerDay?.toString() ?? "");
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
        <Field label={t("team.reportsTo")}>
          {agent.isChiefOfStaff ? (
            t("team.nobody")
          ) : (
            <NativeSelect
              aria-label={t("team.reportsTo")}
              value={agent.reportsTo ?? ""}
              onChange={(e) => commit({ reportsTo: e.target.value || undefined })}
              disabled={save.isPending}
              className="w-48"
            >
              <option value="">{t("team.nobody")}</option>
              {managers.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </NativeSelect>
          )}
        </Field>
        <Field label={t("team.model")}>
          <span className="font-mono text-xs">{agent.model.primary}</span>
          {agent.model.fallback.length ? <span className="block font-mono text-xs text-ink-3">{t("team.fallback")}: {agent.model.fallback.join(", ")}</span> : null}
        </Field>
        {agent.criticModel ? <Field label={t("team.critic")}><span className="font-mono text-xs">{agent.criticModel}</span></Field> : null}
        <Field label={t("team.spentToday")}>
          {fmt.money(status.spentTodayUsd)}
          {status.tokensToday ? <span className="block text-xs text-ink-3">{t("team.usageToday", { tokens: fmt.number(status.tokensToday), turns: fmt.number(status.turnsToday ?? 0) })}</span> : null}
        </Field>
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
        {usable.length ? <Field label={t("team.logins")}>{usable.map((l) => l.label).join(", ")}</Field> : null}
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
          <div className="space-y-1.5">
            <Label htmlFor="agent-tokens">{t("team.tokensPerDay")}</Label>
            <Input id="agent-tokens" type="number" min={0} step={10000} value={tokens} onChange={(e) => setTokens(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="agent-turns">{t("team.turnsPerDay")}</Label>
            <Input id="agent-turns" type="number" min={0} step={1} value={turns} onChange={(e) => setTurns(e.target.value)} />
          </div>
        </div>
        <p className="text-xs text-ink-3">{t("team.cliBudgetHelp")}</p>
        <p className="text-xs text-ink-3">{t(`autonomyHelp.${Number(autonomy) as 0 | 1 | 2 | 3}`)}</p>
        <Button
          size="sm"
          variant="primary"
          disabled={!dirty || save.isPending}
          onClick={() => {
            const b = { ...agent.budget };
            if (budget === "") delete b.usdPerDay;
            else b.usdPerDay = Number(budget);
            if (tokens === "") delete b.tokensPerDay;
            else b.tokensPerDay = Math.round(Number(tokens));
            if (turns === "") delete b.turnsPerDay;
            else b.turnsPerDay = Math.round(Number(turns));
            commit({ autonomy: Number(autonomy) as AgentDefinition["autonomy"], budget: b });
          }}
        >
          {t("common.save")}
        </Button>
      </div>
      {!agent.isChiefOfStaff ? <DeleteAgent agent={agent} /> : null}
    </div>
  );
}

function DeleteAgent({ agent }: { agent: AgentDefinition }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [confirm, setConfirm] = useState(false);
  const remove = useApiMutation("deleteAgent", {
    invalidate: ["listAgents", "today", "logins"],
    onSuccess: () => {
      toast({ title: t("team.deleted", { name: agent.name }), tone: "success" });
      void navigate({ to: "/team" });
    },
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-danger/30 p-4">
      <p className="text-[13px] text-ink-2">{t("team.deleteHelp")}</p>
      <Button size="sm" variant="danger" onClick={() => setConfirm(true)}>
        <Trash2 aria-hidden="true" />
        {t("team.delete")}
      </Button>
      {confirm ? (
        <Dialog open onOpenChange={setConfirm}>
          <DialogContent title={t("team.deleteTitle", { name: agent.name })} description={t("team.deleteBody")} closeLabel={t("common.close")}>
            <div className="flex justify-end gap-2 p-5">
              <Button onClick={() => setConfirm(false)}>{t("common.cancel")}</Button>
              <Button
                variant="danger"
                disabled={remove.isPending}
                onClick={() => {
                  setConfirm(false);
                  remove.mutate({ params: { id: agent.id } });
                }}
              >
                {t("team.deleteConfirm")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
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
  const install = useApiMutation("installTemplate", {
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
                <ul className="grid gap-2 sm:grid-cols-2">
                  {templates.data.map((tpl) => (
                    <li key={tpl.slug} className="flex items-start gap-2 rounded-lg border border-line p-3">
                      <Package className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden="true" />
                      <div className="min-w-0 flex-1">
                        <p className="text-[13px] font-medium text-ink">{tpl.name}</p>
                        <p className="line-clamp-2 text-xs text-ink-3">{tpl.description}</p>
                      </div>
                      <Button type="button" size="sm" onClick={() => install.mutate({ params: { slug: tpl.slug }, body: {} })} disabled={install.isPending} aria-label={t("team.installTemplate", { name: tpl.name })}>
                        {t("team.install")}
                      </Button>
                    </li>
                  ))}
                </ul>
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

function TeamDialog({ team, agents, onClose }: { team?: Team; agents: AgentDefinition[]; onClose: () => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<Team>(() => team ?? { id: newId("team"), name: "", description: "", budget: {}, otherTeams: {}, createdAt: new Date().toISOString() });
  const save = useApiMutation("saveTeam", {
    invalidate: ["listTeams"],
    onSuccess: (x) => {
      toast({ title: t("team.teamSaved", { name: x.name }), tone: "success" });
      onClose();
    },
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  return (
    <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent title={team ? t("team.editTeam", { name: team.name }) : t("team.newTeam")} closeLabel={t("common.close")}>
        <form
          className="space-y-4 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            save.mutate({ params: { id: draft.id }, body: { ...draft, name: draft.name.trim() } });
          }}
        >
          <div className="space-y-1.5">
            <Label htmlFor="team-name">{t("team.name")}</Label>
            <Input id="team-name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} required />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="team-desc">{t("team.fieldDescription")}</Label>
            <Textarea id="team-desc" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} rows={2} />
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="team-lead">{t("team.lead")}</Label>
              <NativeSelect id="team-lead" value={draft.leadAgentId ?? ""} onChange={(e) => setDraft({ ...draft, leadAgentId: e.target.value || undefined })}>
                <option value="">{t("team.nobody")}</option>
                {agents.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
              </NativeSelect>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="team-budget">{t("team.budgetPerDay")}</Label>
              <Input
                id="team-budget"
                type="number"
                min={0}
                step={0.5}
                value={draft.budget.usdPerDay ?? ""}
                onChange={(e) => {
                  const { usdPerDay: _old, ...rest } = draft.budget;
                  setDraft({ ...draft, budget: e.target.value === "" ? rest : { ...rest, usdPerDay: Number(e.target.value) } });
                }}
              />
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={onClose}>{t("common.cancel")}</Button>
            <Button type="submit" variant="primary" disabled={!draft.name.trim() || save.isPending}>{t("common.save")}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Teams with their members; an agent moves to another team from here. */
function TeamsView({ items, onOpen }: { items: { agent: AgentDefinition; status: AgentStatus }[]; onOpen: (id: string) => void }) {
  const { t, fmt } = useI18n();
  const teams = useApiQuery("listTeams");
  const [editing, setEditing] = useState<Team | "new" | null>(null);
  const all = items.map((x) => x.agent);
  const move = useApiMutation("saveAgent", {
    invalidate: ["listAgents"],
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const groups = [...(teams.data ?? []).map((tm) => ({ team: tm as Team | undefined, id: tm.id })), { team: undefined, id: "" }];
  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Button size="sm" onClick={() => setEditing("new")}>
          <Plus aria-hidden="true" />
          {t("team.newTeam")}
        </Button>
      </div>
      {teams.isError ? <ErrorState error={teams.error} onRetry={() => void teams.refetch()} /> : null}
      <div className="grid gap-4 lg:grid-cols-2">
        {groups.map(({ team, id }) => {
          const members = all.filter((a) => (a.teamId ?? "") === id);
          if (!team && !members.length) return null;
          return (
            <section key={id || "none"} className="rounded-xl border border-line bg-surface p-4" aria-label={team?.name ?? t("team.noTeam")}>
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <h2 className="flex items-center gap-2 text-sm font-semibold text-ink">
                    <Users className="size-4 text-ink-3" aria-hidden="true" />
                    {team?.name ?? t("team.noTeam")}
                  </h2>
                  {team?.description ? <p className="mt-0.5 text-xs text-ink-3">{team.description}</p> : null}
                  {team?.budget.usdPerDay !== undefined ? <p className="mt-0.5 text-xs text-ink-3">{t("team.teamBudget", { amount: fmt.money(team.budget.usdPerDay) })}</p> : null}
                </div>
                {team ? (
                  <Button size="sm" variant="ghost" onClick={() => setEditing(team)} aria-label={t("team.editTeam", { name: team.name })}>
                    <Pencil aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
              <ul className="mt-3 space-y-1">
                {members.map((a) => (
                  <li key={a.id} className="flex items-center gap-2">
                    <button type="button" onClick={() => onOpen(a.id)} className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-1.5 py-1 text-start hover:bg-hover">
                      <AgentAvatar agent={a} size="sm" />
                      <span className="truncate text-[13px] text-ink">{a.name}</span>
                      {team?.leadAgentId === a.id ? <Badge tone="accent">{t("team.lead")}</Badge> : null}
                    </button>
                    <NativeSelect
                      aria-label={t("team.moveTo", { name: a.name })}
                      value={a.teamId ?? ""}
                      onChange={(e) => move.mutate({ params: { id: a.id }, body: { ...a, teamId: e.target.value || undefined } })}
                      className="w-36"
                    >
                      <option value="">{t("team.noTeam")}</option>
                      {teams.data?.map((tm) => <option key={tm.id} value={tm.id}>{tm.name}</option>)}
                    </NativeSelect>
                  </li>
                ))}
                {!members.length ? <li className="text-xs text-ink-3">{t("team.noMembers")}</li> : null}
              </ul>
            </section>
          );
        })}
      </div>
      {editing ? <TeamDialog {...(editing === "new" ? {} : { team: editing })} agents={all} onClose={() => setEditing(null)} /> : null}
    </div>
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
              <button
                type="button"
                aria-pressed={view === "teams"}
                onClick={() => void navigate({ search: (s) => ({ ...s, view: "teams" }) })}
                className={cn("flex h-8 items-center gap-1.5 rounded-md px-2.5 text-[13px] text-ink-3", view === "teams" && "bg-hover text-ink")}
              >
                <Users className="size-4" aria-hidden="true" />
                {t("team.viewTeams")}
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
      {items.length ? (view === "chart" ? <OrgChart items={items} onOpen={open} /> : view === "teams" ? <TeamsView items={items} onOpen={open} /> : <AgentTable items={items} onOpen={open} />) : null}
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
