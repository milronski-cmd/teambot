import type { ComponentProps, CSSProperties, ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { AlertTriangle, ChevronRight, ExternalLink, type LucideIcon } from "lucide-react";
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

export function AgentAvatar({ agent, size = "md", className }: { agent: Pick<AgentDefinition, "id" | "name" | "color">; size?: "xs" | "sm" | "md" | "lg"; className?: string }) {
  const style = { "--h": hueFor(agent) } as CSSProperties;
  const initials = agent.name.split(/\s+/).map((p) => p[0]).join("").slice(0, 2).toUpperCase();
  return (
    <span
      aria-hidden="true"
      style={style}
      className={cn(
        "inline-flex shrink-0 select-none items-center justify-center rounded-full font-semibold",
        "bg-[oklch(0.93_0.045_var(--h))] text-[oklch(0.4_0.1_var(--h))] dark:bg-[oklch(0.34_0.06_var(--h))] dark:text-[oklch(0.9_0.05_var(--h))]",
        size === "xs" ? "size-4 text-[8px]" : size === "sm" ? "size-6 text-2xs" : size === "lg" ? "size-11 text-base" : "size-8 text-xs",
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
    <span className={cn("inline-flex items-center gap-1.5 text-sm text-ink-2", className)}>
      <StatusDot state={state} />
      {t(`agentState.${state}`)}
    </span>
  );
}

/** The top of every page: title, one line about it, and at most a couple of actions. Actions go under the title on narrow screens. */
export function PageHeader({ title, description, actions, meta }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; meta?: ReactNode }) {
  return (
    <header className="mb-8 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        <h1 className="font-display text-2xl font-semibold tracking-[-0.015em] text-ink">{title}</h1>
        {description ? <p className="mt-1 max-w-2xl text-base text-ink-3">{description}</p> : null}
        {meta ? <div className="mt-3">{meta}</div> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </header>
  );
}

/** A titled block of a page. `count` shows how many items it holds; `action` is a link or a small button on the right. */
export function Section({
  title,
  action,
  children,
  className,
  id,
  count,
  description,
}: {
  title: ReactNode;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
  id?: string;
  count?: number;
  description?: ReactNode;
}) {
  return (
    <section className={cn("min-w-0", className)} aria-labelledby={id}>
      <div className="mb-3 flex items-end justify-between gap-3">
        <div className="min-w-0">
          <h2 id={id} className="flex items-center gap-2 text-base font-semibold text-ink">
            {title}
            {count ? <span className="tabular rounded-full bg-hover px-1.5 text-xs font-medium text-ink-2">{count}</span> : null}
          </h2>
          {description ? <p className="mt-0.5 text-sm text-ink-3">{description}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

/** "Alles bekijken"-style link next to a section title. */
export function SectionLink({ children, ...props }: Omit<ComponentProps<typeof Link>, "className" | "children"> & { children: ReactNode }) {
  return (
    <Link {...props} className="inline-flex shrink-0 items-center gap-0.5 rounded-md text-sm font-medium text-accent-text hover:underline">
      {children}
      <ChevronRight className="size-3.5 rtl:rotate-180" aria-hidden="true" />
    </Link>
  );
}

/**
 * Nothing to show. The block variant fills the space of a list (icon, line, optional body and action); the compact
 * variant is one quiet line inside a section.
 */
export function EmptyState({
  icon: Icon,
  title,
  body,
  action,
  className,
  compact = false,
}: {
  icon?: LucideIcon;
  title: ReactNode;
  body?: ReactNode;
  action?: ReactNode;
  className?: string;
  compact?: boolean;
}) {
  if (compact) {
    return (
      <div className={cn("flex items-start gap-3 rounded-xl border border-line bg-surface px-4 py-3.5", className)}>
        {Icon ? <Icon className="mt-0.5 size-4 shrink-0 text-ink-3" aria-hidden="true" /> : null}
        <div className="min-w-0 flex-1">
          <p className="text-base text-ink-2">{title}</p>
          {body ? <p className="text-sm text-ink-3">{body}</p> : null}
        </div>
        {action}
      </div>
    );
  }
  return (
    <div className={cn("flex flex-col items-center justify-center gap-1.5 rounded-xl border border-line bg-sunken/60 px-6 py-10 text-center", className)}>
      {Icon ? (
        <span className="mb-1.5 flex size-9 items-center justify-center rounded-full bg-surface text-ink-3 shadow-raised">
          <Icon className="size-[18px]" aria-hidden="true" />
        </span>
      ) : null}
      <p className="text-base font-medium text-ink">{title}</p>
      {body ? <p className="max-w-sm text-sm text-ink-3">{body}</p> : null}
      {action ? <div className="mt-2">{action}</div> : null}
    </div>
  );
}

export function ErrorState({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  const { t } = useI18n();
  return (
    <div role="alert" className="flex items-start gap-3 rounded-xl border border-danger/30 bg-danger-soft px-4 py-3">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-danger-text" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="text-base font-medium text-danger-text">{t("common.loadError")}</p>
        <p className="mt-0.5 break-words text-sm text-ink-2">{error instanceof Error ? error.message : String(error)}</p>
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
        <Skeleton key={i} className="h-14 w-full rounded-xl" />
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

export function OutcomeBadge({ outcome, className }: { outcome: TaskOutcome; className?: string }) {
  const { t } = useI18n();
  return (
    <Badge tone={OUTCOME_TONE[outcome]} {...(className ? { className } : {})}>
      {t(`outcome.${outcome}`)}
    </Badge>
  );
}

const TASK_TONE: Record<Task["status"], BadgeTone> = {
  queued: "neutral", running: "accent", "waiting-approval": "warning", "waiting-user": "warning", blocked: "danger", paused: "neutral", done: "success", failed: "danger", cancelled: "neutral",
};

/** A queued task with a planned start in the future (a follow-up check) shows that date instead of "queued". */
export function TaskStatusBadge({ status, startAt }: { status: Task["status"]; startAt?: string | undefined }) {
  const { t, fmt } = useI18n();
  if (status === "queued" && startAt && Date.parse(startAt) > Date.now()) return <Badge tone="outline">{t("taskStatus.planned", { date: fmt.date(startAt) })}</Badge>;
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
            <span className="text-sm text-ink">{e.claim}</span>
            {e.value ? <span className="tabular text-sm font-semibold text-ink">{e.value}</span> : null}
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

export function KeyHint({ children, className }: { children: ReactNode; className?: string }) {
  return <kbd className={cn("rounded-md border border-line bg-surface px-1.5 py-px font-sans text-2xs font-medium text-ink-3", className)}>{children}</kbd>;
}

export function agentName(agents: { agent: AgentDefinition }[] | AgentDefinition[] | undefined, id: string | undefined): string {
  if (!id || !agents) return id ?? "";
  for (const x of agents) {
    const a = "agent" in x ? x.agent : x;
    if (a.id === id) return a.name;
  }
  return id;
}
