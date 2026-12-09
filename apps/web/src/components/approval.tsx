import { useState } from "react";
import { Check, X } from "lucide-react";
import type { Approval } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { cn } from "../lib/cn.ts";
import { AgentAvatar } from "./common.tsx";
import { Badge, type BadgeTone } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { NativeSelect } from "./ui/input.tsx";
import { toast } from "./toaster.tsx";

type Scope = NonNullable<Approval["scope"]>;

const CRITIC_TONE: Record<NonNullable<Approval["critic"]>["necessity"], BadgeTone> = { needed: "neutral", questionable: "warning", "not-needed": "danger" };

/** The exact input of a gated tool call (the gate puts it in payload.input), so the person sees what they approve. */
function toolInput(a: Approval): [string, string][] {
  const input = a.kind === "tool-call" ? a.payload.input : undefined;
  if (!input || typeof input !== "object" || Array.isArray(input)) return [];
  return Object.entries(input as Record<string, unknown>).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]);
}

/** One approval request with its plain-language reason; approve once / for this task / always for this agent, or deny. */
export function ApprovalItem({ approval, compact = false, className }: { approval: Approval; compact?: boolean; className?: string }) {
  const { t, fmt } = useI18n();
  const agents = useApiQuery("listAgents");
  const agent = agents.data?.find((x) => x.agent.id === approval.agentId)?.agent;
  const [scope, setScope] = useState<Scope>("once");
  const decide = useApiMutation("decide", {
    invalidate: ["approvals", "today", "decisions"],
    onSuccess: (a) => toast({ title: a.status === "approved" ? t("approval.approved") : t("approval.denied"), body: a.title, tone: a.status === "approved" ? "success" : "info" }),
    onError: (err) => toast({ title: t("approval.failed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const pending = approval.status === "pending";
  const input = pending ? toolInput(approval) : [];
  const send = (approve: boolean) => decide.mutate({ params: { id: approval.id }, body: { approve, scope } });

  return (
    <article className={cn("rounded-xl border border-line bg-surface p-4", className)} aria-label={approval.title}>
      <div className="flex items-start gap-3">
        {agent ? <AgentAvatar agent={agent} /> : null}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="text-base font-semibold text-ink">{approval.title}</h3>
            <Badge tone="outline">{t(`approvalKind.${approval.kind}`)}</Badge>
            {approval.critic ? (
              <Badge tone={CRITIC_TONE[approval.critic.necessity]} title={approval.critic.reason}>
                {t("approval.critic", { verdict: t(`necessity.${approval.critic.necessity}`).toLowerCase() })}
              </Badge>
            ) : null}
            {!pending ? <Badge tone={approval.status === "approved" ? "success" : "neutral"}>{t(`approvalStatus.${approval.status}`)}</Badge> : null}
          </div>
          <p className="mt-0.5 text-xs text-ink-3">
            {agent?.name ?? approval.agentId} · <time dateTime={approval.createdAt}>{fmt.relative(approval.createdAt)}</time>
          </p>
          <p className={cn("mt-2 text-sm leading-relaxed text-ink-2", compact && "line-clamp-2")}>{approval.explanation}</p>
          {input.length ? (
            <dl aria-label={t("approval.input")} className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 rounded-lg bg-sunken px-3 py-2 text-xs">
              {(compact ? input.slice(0, 3) : input).map(([k, v]) => (
                <div key={k} className="contents">
                  <dt className="text-ink-3">{k}</dt>
                  <dd className={cn("break-words font-mono text-ink-2", compact ? "truncate" : "line-clamp-6")}>{v}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {pending ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button variant="primary" size="sm" onClick={() => send(true)} disabled={decide.isPending}>
                <Check aria-hidden="true" />
                {t("approval.approve")}
              </Button>
              <Button variant="secondary" size="sm" onClick={() => send(false)} disabled={decide.isPending}>
                <X aria-hidden="true" />
                {t("approval.deny")}
              </Button>
              {!compact ? (
                <label className="ms-auto flex items-center gap-2 text-xs text-ink-3">
                  {t("approval.scope")}
                  <NativeSelect value={scope} onChange={(e) => setScope(e.target.value as Scope)} className="h-8 w-auto text-sm">
                    <option value="once">{t("approvalScope.once")}</option>
                    {approval.taskId ? <option value="task">{t("approvalScope.task")}</option> : null}
                    <option value="always-for-agent">{t("approvalScope.always-for-agent", { name: agent?.name ?? "" })}</option>
                  </NativeSelect>
                </label>
              ) : null}
            </div>
          ) : approval.decidedAt ? (
            <p className="mt-2 text-xs text-ink-3">
              {t("approval.decidedVia", { via: t(`approvalVia.${approval.decidedVia ?? "dashboard"}`), when: fmt.relative(approval.decidedAt) })}
            </p>
          ) : null}
        </div>
      </div>
    </article>
  );
}
