import type { CSSProperties, ReactNode } from "react";
import { AlertTriangle, ExternalLink, type LucideIcon } from "lucide-react";
import type { AgentDefinition, AgentStatus, Evidence, Provenance, Task, TaskOutcome, Trust } from "@teambot/contracts";
import { useI18n } from "../i18n/i18n.tsx";
import { cn } from "../lib/cn.ts";
import { webHref } from "../lib/web-href.ts";
import { Badge, type BadgeTone } from "./ui/badge.tsx";
import { Button } from "./ui/button.tsx";
import { Skeleton } from "./ui/skeleton.tsx";

const HUES: Record<string, number> = { teal: 190, blue: 250, violet: 295, purple: 300, amber: 75, orange: 50, rose: 10, red: 25, green: 150, slate: 255, cyan: 210, pink: 345 };

function hueFor(agent: Pick<AgentDefinition, "id" | "color">): number {
  if (agent.color && agent.color in HUES) return HUES[agent.color]!;
  let h = 0;
  for (const c of agent.id) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

export function AgentAvatar({ agent, size = "md", className }: { agent: Pick<AgentDefinition, "id" | "name" | "color">; size?: "sm" | "md" | "lg"; className?: string }) {
  const style = { "--h": hueFor(agent) } as CSSProperties;
  const initials = agent.name.split(/\s+/).map((p) => p[0]).join("").slice(0, 2).toUpperCase();
  return (
    <span
      aria-hidden="true"
      style={style}
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold",
        "bg-[oklch(0.93_0.045_var(--h))] text-[oklch(0.4_0.1_var(--h))] dark:bg-[oklch(0.34_0.06_var(--h))] dark:text-[oklch(0.9_0.05_var(--h))]",
        size === "sm" ? "size-6 text-[10px]" : size === "lg" ? "size-11 text-sm" : "size-8 text-xs",
        className,
      )}
    >
      {initials}
    </span>
  );
}

type State = AgentStatus["state"];
const STATE_TONE: Record<State, "accent" | "warning" | "danger" | "neutral"> = {
  working: "accent",
  "waiting-approval": "warning",
  "waiting-user": "warning",
  paused: "neutral",
  idle: "neutral",
  error: "danger",
  "over-budget": "danger",
};

export function StatusDot({ state, className }: { state: State; className?: string }) {
  const tone = STATE_TONE[state];
  return (
    <span
      aria-hidden="true"
      className={cn(
        "inline-block size-2 shrink-0 rounded-full",
        tone === "accent" && "bg-accent animate-breathe",
        tone === "warning" && "bg-warning",
        tone === "danger" && "bg-danger",
        tone === "neutral" && "bg-line-strong",
        className,
      )}
    />
  );
}

export function AgentStateLabel({ state, className }: { state: State; className?: string }) {
  const { t } = useI18n();
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-[13px] text-ink-2", className)}>
      <StatusDot state={state} />
      {t(`agentState.${state}`)}
    </span>
  );
}

export function PageHeader({ title, description, actions }: { title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="mb-8 flex flex-wrap items-end justify-between gap-4">
      <div className="min-w-0">
        <h1 className="text-2xl font-semibold tracking-[-0.01em] text-ink">{title}</h1>
        {description ? <p className="mt-1 max-w-2xl text-sm text-ink-3">{description}</p> : null}
      </div>
      {actions ? <div className="flex items-center gap-2">{actions}</div> : null}
    </header>
  );
}

export function Section({ title, action, children, className, id }: { title: ReactNode; action?: ReactNode; children: ReactNode; className?: string; id?: string }) {
  return (
    <section className={cn("min-w-0", className)} aria-labelledby={id}>
      <div className="mb-3 flex items-center justify-between gap-3">
        <h2 id={id} className="text-[13px] font-semibold text-ink-2">
          {title}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}

export function EmptyState({ icon: Icon, title, body, action, className }: { icon?: LucideIcon; title: ReactNode; body?: ReactNode; action?: ReactNode; className?: string }) {
  return (
    <div className={cn("flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed border-line px-6 py-10 text-center", className)}>
      {Icon ? <Icon className="size-5 text-ink-3" aria-hidden="true" /> : null}
      <p className="text-sm font-medium text-ink-2">{title}</p>
      {body ? <p className="max-w-sm text-[13px] text-ink-3">{body}</p> : null}
      {action}
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <div role="alert" className="flex items-start gap-3 rounded-xl border border-line bg-danger-soft px-4 py-3">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger-text" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium text-danger-text">{t("common.loadError")}</p>
        <p className="mt-0.5 break-words text-[13px] text-ink-2">{error instanceof Error ? error.message : String(error)}</p>
      </div>
      {onRetry ? (
        <Button size="sm" onClick={onRetry}>
          {t("common.retry")}
        </Button>
      ) : null}
    </div>
  );
}

export function LoadingRows({ rows = 3, className }: { rows?: number; className?: string }) {
  const { t } = useI18n();
  return (
    <div className={cn("space-y-2", className)} role="status" aria-label={t("common.loading")}>
      {Array.from({ length: rows }, (_, i) => (
        <Skeleton key={i} className="h-12 w-full" />
      ))}
    </div>
  );
}

const TRUST_TONE: Record<Trust, BadgeTone> = { official: "success", "own-result": "accent", community: "neutral", unverified: "warning" };

export function TrustBadge({ trust }: { trust: Trust }) {
  const { t } = useI18n();
  return <Badge tone={TRUST_TONE[trust]}>{t(`trust.${trust}`)}</Badge>;
}

const OUTCOME_TONE: Record<TaskOutcome, BadgeTone> = { succeeded: "success", "nothing-needed": "accent", partially: "warning", failed: "danger", "needs-decision": "warning" };

export function OutcomeBadge({ outcome }: { outcome: TaskOutcome }) {
  const { t } = useI18n();
  return <Badge tone={OUTCOME_TONE[outcome]}>{t(`outcome.${outcome}`)}</Badge>;
}

const TASK_TONE: Record<Task["status"], BadgeTone> = {
  queued: "neutral", running: "accent", "waiting-approval": "warning", "waiting-user": "warning", blocked: "danger", paused: "neutral", done: "success", failed: "danger", cancelled: "neutral",
};

export function TaskStatusBadge({ status }: { status: Task["status"] }) {
  const { t } = useI18n();
  return <Badge tone={TASK_TONE[status]}>{t(`taskStatus.${status}`)}</Badge>;
}

export function SourceLine({ source, className }: { source: Provenance; className?: string }) {
  const { t, fmt } = useI18n();
  const label = source.title ?? source.ref ?? t(`sourceKind.${source.kind}`);
  const href = webHref(source.url);
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-center gap-x-1.5 text-xs text-ink-3", className)}>
      <span>{t(`sourceKind.${source.kind}`)}</span>
      <span aria-hidden="true">·</span>
      {href ? (
        <a href={href} target="_blank" rel="noreferrer noopener" className="inline-flex items-center gap-0.5 truncate text-accent-text hover:underline">
          {label}
          <ExternalLink className="size-3" aria-hidden="true" />
        </a>
      ) : (
        <span className="truncate">{label}</span>
      )}
      <span aria-hidden="true">·</span>
      <time dateTime={source.at}>{fmt.relative(source.at)}</time>
    </span>
  );
}

export function EvidenceList({ evidence, className }: { evidence: Evidence[]; className?: string }) {
  if (!evidence.length) return null;
  return (
    <ul className={cn("space-y-2", className)}>
      {evidence.map((e, i) => (
        <li key={i} className="rounded-lg bg-sunken px-3 py-2">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="text-[13px] text-ink">{e.claim}</span>
            {e.value ? <span className="tabular text-[13px] font-semibold text-ink">{e.value}</span> : null}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-2">
            <SourceLine source={e.source} />
            <TrustBadge trust={e.trust} />
          </div>
        </li>
      ))}
    </ul>
  );
}

export function Sparkline({ values, label, className, direction = "up" }: { values: number[]; label: string; className?: string; direction?: "up" | "down" }) {
  if (values.length < 2) return null;
  const w = 120;
  const h = 32;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const points = values.map((v, i) => `${(i / (values.length - 1)) * w},${h - 3 - ((v - min) / span) * (h - 6)}`).join(" ");
  const last = values[values.length - 1]!;
  const first = values[0]!;
  const good = direction === "up" ? last >= first : last <= first;
  return (
    <svg viewBox={`0 0 ${w} ${h}`} className={cn("h-8 w-[120px] overflow-visible", className)} role="img" aria-label={label}>
      <polyline points={points} fill="none" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={good ? "stroke-accent" : "stroke-warning"} />
    </svg>
  );
}

export function KeyHint({ children }: { children: ReactNode }) {
  return <kbd className="rounded border border-line bg-surface px-1.5 py-px font-mono text-[11px] text-ink-3">{children}</kbd>;
}

export function agentName(agents: { agent: AgentDefinition }[] | AgentDefinition[] | undefined, id: string | undefined): string {
  if (!id || !agents) return id ?? "";
  for (const x of agents) {
    const a = "agent" in x ? x.agent : x;
    if (a.id === id) return a.name;
  }
  return id;
}
