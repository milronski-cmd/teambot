import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Activity, BookOpen, Brain, CheckCircle2, ChevronLeft, ChevronRight, CircleAlert, FileDiff, Gavel, MessageCircleQuestion, MessageSquare, Navigation, Pause, Play, Rocket, ShieldQuestion, Wrench, type LucideIcon } from "lucide-react";
import type { Run, RunReport, Task, TaskAction, TaskStep, TaskStepRecord } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { cn } from "../lib/cn.ts";
import { runSteps, type RunStep } from "../lib/run-steps.ts";
import { AgentAvatar, EmptyState, ErrorState, EvidenceList, LoadingRows, OutcomeBadge, PageHeader, TaskStatusBadge, agentName } from "../components/common.tsx";
import { Markdown } from "../components/markdown.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { toast } from "../components/toaster.tsx";
import { Input, NativeSelect, Textarea } from "../components/ui/input.tsx";

const STEPS: TaskStep[] = ["understand", "research", "plan", "delegate", "verify", "report"];
type Filter = "all" | "active" | "waiting" | "done";
const FILTERS: Record<Filter, Task["status"][] | null> = {
  all: null,
  active: ["queued", "running", "paused", "blocked"],
  waiting: ["waiting-approval", "waiting-user"],
  done: ["done", "failed", "cancelled"],
};

function Stepper({ task }: { task: Task }) {
  const { t } = useI18n();
  const current = STEPS.indexOf(task.step);
  const finished = task.status === "done";
  return (
    <ol className="flex flex-wrap items-center gap-1" aria-label={t("runs.steps")}>
      {STEPS.map((s, i) => {
        const done = finished || i < current;
        const active = !finished && i === current;
        return (
          <li key={s} className="flex items-center gap-1" aria-current={active ? "step" : undefined}>
            <span
              className={cn(
                "rounded-full px-2.5 py-0.5 text-xs",
                active ? "bg-accent text-accent-ink" : done ? "bg-accent-soft text-accent-text" : "bg-hover text-ink-3",
              )}
            >
              {t(`taskStep.${s}`)}
            </span>
            {i < STEPS.length - 1 ? <span className="h-px w-3 bg-line-strong" aria-hidden="true" /> : null}
          </li>
        );
      })}
    </ol>
  );
}

const STEP_ICON: Record<RunStep["kind"], LucideIcon> = {
  started: Rocket, skill: BookOpen, tool: Wrench, text: MessageSquare, reasoning: Brain, approval: ShieldQuestion,
  decision: Gavel, change: FileDiff, message: MessageSquare, finished: CheckCircle2, status: Activity,
};

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** What the run reported at the end: summary, findings and (outcome ask-user) the question it asks. */
export function ReportBlock({ report }: { report: RunReport }) {
  const { t } = useI18n();
  return (
    <div className="mt-1 space-y-2 text-[13px] text-ink-2">
      <p>
        <Badge tone="outline" className="me-2">{t(`runOutcome.${report.outcome}`)}</Badge>
        {report.summary}
      </p>
      {report.reason ? <p className="text-xs text-ink-3">{t(`runReason.${report.reason}`)}{report.retryAt ? ` · ${t("runs.retryAt", { at: report.retryAt.slice(11, 16) })}` : ""}</p> : null}
      {report.findings.length ? <ul className="list-disc space-y-0.5 ps-5">{report.findings.map((f, i) => <li key={i}>{f}</li>)}</ul> : null}
      {report.question ? (
        <p className="flex gap-2 font-medium text-ink">
          <MessageCircleQuestion className="mt-0.5 size-4 shrink-0 text-accent-text" aria-hidden="true" />
          {report.question.text}
        </p>
      ) : null}
    </div>
  );
}

function StepBody({ step }: { step: RunStep }) {
  const { t, fmt } = useI18n();
  switch (step.kind) {
    case "started":
      return <p className="text-[13px] text-ink-2">{t("runs.stepStarted", { model: step.model })}</p>;
    case "skill":
      return <p className="text-[13px] text-ink-2">{t("runs.stepSkill", { skill: step.skillId, version: step.version })}</p>;
    case "tool": {
      const r = step.result;
      return (
        <div className="space-y-2">
          <p className="flex flex-wrap items-center gap-2 text-[13px] text-ink">
            <span className="font-mono">{step.call.toolId}</span>
            {r ? (
              r.gate !== "allowed" ? (
                <Badge tone="warning">{t(`gate.${r.gate}`)}</Badge>
              ) : r.ok ? (
                <Badge tone="success">{t("runs.ok")}</Badge>
              ) : (
                <Badge tone="danger">{t("runs.failed")}</Badge>
              )
            ) : (
              <Badge tone="accent">{t("runs.busy")}</Badge>
            )}
            {r ? <span className="tabular text-xs text-ink-3">{fmt.number(r.durationMs / 1000, 1)} s{r.costUsd ? ` · ${fmt.money(r.costUsd)}` : ""}</span> : null}
          </p>
          <details className="group">
            <summary className="cursor-pointer text-xs text-ink-3 hover:text-ink-2">{t("runs.inputOutput")}</summary>
            <pre className="mt-1.5 max-h-48 overflow-auto rounded-lg bg-sunken px-3 py-2 font-mono text-[11px] text-ink-2">
              {JSON.stringify({ input: step.call.input, output: r?.output, error: r?.error }, null, 2)}
            </pre>
          </details>
        </div>
      );
    }
    case "text":
    case "message":
      return <Markdown text={step.text} className="text-[13px]" />;
    case "reasoning":
      return <p className="whitespace-pre-wrap text-[13px] italic text-ink-3">{step.text}</p>;
    case "approval":
      return <p className="text-[13px] text-ink-2">{t("runs.stepApproval", { title: step.title })}</p>;
    case "decision":
      return <p className="text-[13px] text-ink-2">{step.label}</p>;
    case "change":
      return <p className="text-[13px] text-ink-2"><span className="font-mono text-xs">{step.resource}</span> · {t(`changeStatus.${step.status as "proposed"}`)}</p>;
    case "status":
      return <p className="text-[13px] text-ink-2">{t(`runStatus.${step.status}`)}</p>;
    case "finished":
      return (
        <div>
          <p className="text-[13px] text-ink-2">{t(`runStatus.${step.status}`)}{step.error ? ` — ${step.error}` : ""}</p>
          {step.report ? <ReportBlock report={step.report} /> : null}
        </div>
      );
  }
}

/** Sends an extra instruction into a running run (POST /runs/:id/steer); the agent picks it up at its next step. */
function SteerBox({ runId }: { runId: string }) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const steer = useApiMutation("steer", {
    onSuccess: () => {
      setText("");
      toast({ title: t("runs.steered"), tone: "success" });
    },
    onError: (err) => toast({ title: t("runs.steerFailed"), body: errorText(err), tone: "danger" }),
  });
  return (
    <form
      className="flex gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (text.trim()) steer.mutate({ params: { id: runId }, body: { text: text.trim() } });
      }}
    >
      <Input value={text} onChange={(e) => setText(e.target.value)} placeholder={t("runs.steerPlaceholder")} aria-label={t("runs.steer")} />
      <Button type="submit" size="sm" disabled={!text.trim() || steer.isPending}>
        <Navigation aria-hidden="true" />
        {t("runs.steer")}
      </Button>
    </form>
  );
}

/** A task waiting for the user: the question from the last run's report, its options and a free answer. */
function AnswerBox({ task, report }: { task: Task; report: RunReport | undefined }) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const answer = useApiMutation("answerTask", {
    invalidate: ["getTask", "listTasks", "today", "messages"],
    onSuccess: () => {
      setText("");
      toast({ title: t("inbox.answerSent"), tone: "success" });
    },
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
  const send = (value: string) => answer.mutate({ params: { id: task.id }, body: { text: value } });
  return (
    <section className="rounded-xl border border-accent/40 bg-accent-soft/40 p-4" aria-label={t("runs.question")}>
      <h3 className="flex items-center gap-2 text-[13px] font-semibold text-ink">
        <MessageCircleQuestion className="size-4 text-accent-text" aria-hidden="true" />
        {report?.question?.text ?? t("runs.waitingForYou")}
      </h3>
      {report?.question?.options.length ? (
        <div className="mt-3 flex flex-wrap gap-2">
          {report.question.options.map((o) => (
            <Button key={o} size="sm" onClick={() => send(o)} disabled={answer.isPending}>
              {o}
            </Button>
          ))}
        </div>
      ) : null}
      <form
        className="mt-3 flex items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) send(text.trim());
        }}
      >
        <Textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} placeholder={t("inbox.answerPlaceholder")} aria-label={t("runs.answer")} />
        <Button type="submit" size="sm" variant="primary" disabled={!text.trim() || answer.isPending}>
          {t("inbox.send")}
        </Button>
      </form>
    </section>
  );
}

function stepOutput(output: unknown): string[] {
  if (output === null || output === undefined) return [];
  if (typeof output === "string") return [output];
  if (Array.isArray(output)) return output.map((x) => (typeof x === "string" ? x : JSON.stringify(x)));
  if (typeof output === "object") {
    return Object.entries(output as Record<string, unknown>).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" · ") : typeof v === "string" ? v : JSON.stringify(v)}`);
  }
  return [String(output)];
}

/** The task-flow step log (TaskStepRecord: understand → research → … with what each step produced). */
function StepLog({ steps }: { steps: TaskStepRecord[] }) {
  const { t, fmt } = useI18n();
  if (!steps.length) return null;
  return (
    <div>
      <h3 className="mb-1.5 text-[13px] font-semibold text-ink-2">{t("runs.stepLog")}</h3>
      <ol className="space-y-2">
        {steps.map((s, i) => (
          <li key={i} className="rounded-lg border border-line px-3 py-2">
            <p className="text-xs text-ink-3">
              <span className="font-medium text-ink-2">{STEPS.includes(s.step as TaskStep) ? t(`taskStep.${s.step as TaskStep}`) : s.step}</span> · <time dateTime={s.at}>{fmt.time(s.at)}</time>
            </p>
            <ul className="mt-1 space-y-0.5 text-[13px] text-ink-2">
              {stepOutput(s.output).map((line, j) => <li key={j} className="break-words">{line}</li>)}
            </ul>
          </li>
        ))}
      </ol>
    </div>
  );
}

function Playback({ runId }: { runId: string }) {
  const { t, fmt } = useI18n();
  const q = useApiQuery("getRun", { params: { id: runId } });
  const { steps, usage } = useMemo(() => runSteps(q.data?.events ?? []), [q.data]);
  const [cursor, setCursor] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const pos = cursor ?? steps.length - 1;
  const activeRef = useRef<HTMLLIElement>(null);

  useEffect(() => {
    if (!playing) return;
    const timer = setInterval(() => {
      setCursor((c) => {
        const next = (c ?? -1) + 1;
        if (next >= steps.length - 1) setPlaying(false);
        return Math.min(next, steps.length - 1);
      });
    }, 900);
    return () => clearInterval(timer);
  }, [playing, steps.length]);
  useEffect(() => {
    if (cursor !== null) activeRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [cursor]);

  if (q.isLoading) return <LoadingRows rows={4} />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const run = q.data!.run;
  const duration = run.endedAt ? (Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 60000 : undefined;

  return (
    <div className="space-y-4">
      {run.status === "running" || run.status === "waiting-approval" ? <SteerBox runId={run.id} /> : null}
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-ink-3">{t("runs.skillsUsed")}</span>
        {run.skillsLoaded.length ? (
          run.skillsLoaded.map((s) => (
            <Badge key={`${s.skillId}@${s.version}`} tone="accent">
              <BookOpen aria-hidden="true" />
              {s.skillId} · v{s.version}
            </Badge>
          ))
        ) : (
          <span className="text-xs text-ink-3">{t("runs.noSkills")}</span>
        )}
        <span className="text-[11px] text-ink-3">{t("runs.fromTrace")}</span>
      </div>

      {steps.length ? (
        <>
          <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2">
            <Button size="icon-sm" variant="ghost" onClick={() => setCursor(Math.max(0, pos - 1))} disabled={pos <= 0} aria-label={t("runs.prev")}>
              <ChevronLeft aria-hidden="true" />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              onClick={() => {
                if (!playing && pos >= steps.length - 1) setCursor(0);
                setPlaying((p) => !p);
              }}
              aria-label={playing ? t("runs.pause") : t("runs.play")}
            >
              {playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
            </Button>
            <Button size="icon-sm" variant="ghost" onClick={() => setCursor(Math.min(steps.length - 1, pos + 1))} disabled={pos >= steps.length - 1} aria-label={t("runs.next")}>
              <ChevronRight aria-hidden="true" />
            </Button>
            <input
              type="range"
              min={0}
              max={steps.length - 1}
              value={pos}
              onChange={(e) => {
                setPlaying(false);
                setCursor(Number(e.target.value));
              }}
              aria-label={t("runs.position")}
              className="mx-2 min-w-24 flex-1 accent-[var(--accent)]"
            />
            <span className="tabular text-xs text-ink-3">{t("runs.stepOf", { n: pos + 1, total: steps.length })}</span>
          </div>
          <ol className="relative space-y-1 border-s border-line ps-5">
            {steps.map((s, i) => {
              const Icon = STEP_ICON[s.kind];
              const failed = (s.kind === "tool" && s.result && !s.result.ok) || (s.kind === "finished" && s.status === "failed");
              return (
                <li
                  key={i}
                  ref={i === pos ? activeRef : undefined}
                  aria-current={i === pos ? "step" : undefined}
                  className={cn("relative rounded-lg px-3 py-2.5 transition-opacity", i === pos && "bg-accent-soft", i > pos && "opacity-35")}
                >
                  <span className="absolute -start-[29px] top-3 flex size-4 items-center justify-center rounded-full bg-bg">
                    {failed ? <CircleAlert className="size-4 text-warning-text" aria-hidden="true" /> : <Icon className="size-4 text-ink-3" aria-hidden="true" />}
                  </span>
                  <p className="mb-0.5 text-[11px] text-ink-3">
                    {t(`runStepKind.${s.kind}`)} · <time dateTime={s.at}>{fmt.time(s.at)}</time>
                  </p>
                  <StepBody step={s} />
                </li>
              );
            })}
          </ol>
        </>
      ) : (
        <EmptyState title={t("runs.noSteps")} />
      )}
      <p className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-3">
        <span className="font-mono">{run.model}</span>
        {usage ? <span className="tabular">{t("runs.tokens", { input: fmt.number(usage.inputTokens), output: fmt.number(usage.outputTokens) })}</span> : null}
        {usage ? <span className="tabular">{fmt.money(usage.costUsd)}</span> : null}
        {duration !== undefined ? <span className="tabular">{t("runs.duration", { minutes: fmt.number(duration, 1) })}</span> : null}
      </p>
    </div>
  );
}

function TaskDetail({ taskId, runId }: { taskId: string; runId?: string }) {
  const { t, fmt } = useI18n();
  const navigate = useNavigate({ from: "/runs" });
  const q = useApiQuery("getTask", { params: { id: taskId } });
  const agents = useApiQuery("listAgents");
  const action = useApiMutation("taskAction", {
    invalidate: ["getTask", "listTasks", "today"],
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const act = (a: TaskAction) => action.mutate({ params: { id: taskId, action: a } });
  if (q.isLoading) return <LoadingRows rows={5} />;
  if (q.isError) return <ErrorState error={q.error} onRetry={() => void q.refetch()} />;
  const { task, runs, subtasks, steps } = q.data!;
  const owner = agents.data?.find((x) => x.agent.id === task.ownerAgentId)?.agent;
  const selected = runs.find((r) => r.id === runId) ?? [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  const terminal = ["done", "failed", "cancelled"].includes(task.status);
  const lastReport = [...runs].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).find((r) => r.report)?.report;

  return (
    <div className="space-y-6">
      <div>
        <div className="flex flex-wrap items-center gap-2">
          <TaskStatusBadge status={task.status} />
          {task.result ? <OutcomeBadge outcome={task.result.outcome} /> : null}
          {task.priority !== "normal" ? <Badge tone="outline">{t(`priority.${task.priority}`)}</Badge> : null}
          <Badge tone="outline">{task.type}</Badge>
        </div>
        <h2 className="mt-2 text-lg font-semibold text-ink">{task.title}</h2>
        <p className="mt-1 text-[13px] text-ink-2">{task.goal}</p>
        <p className="mt-2 flex items-center gap-2 text-xs text-ink-3">
          {owner ? <AgentAvatar agent={owner} size="sm" /> : null}
          {owner?.name ?? task.ownerAgentId} · {task.createdBy === "user" ? t("runs.createdByYou") : t("runs.createdBy", { who: agentName(agents.data, task.createdBy) })} · {fmt.relative(task.createdAt)}
        </p>
      </div>
      <Stepper task={task} />
      {task.status === "waiting-user" ? <AnswerBox task={task} report={lastReport} /> : null}
      {!terminal ? (
        <div className="flex gap-2">
          {task.status === "paused" ? (
            <Button size="sm" onClick={() => act("resume")}>{t("runs.resume")}</Button>
          ) : (
            <Button size="sm" onClick={() => act("pause")}>{t("runs.pauseTask")}</Button>
          )}
          <Button size="sm" variant="danger" onClick={() => act("cancel")}>{t("runs.cancel")}</Button>
        </div>
      ) : null}
      {task.doneWhen.length || task.requiredEvidence.length ? (
        <div className="grid gap-4 sm:grid-cols-2">
          {task.doneWhen.length ? (
            <div>
              <h3 className="mb-1.5 text-[13px] font-semibold text-ink-2">{t("runs.doneWhen")}</h3>
              <ul className="list-disc space-y-0.5 ps-5 text-[13px] text-ink-2">{task.doneWhen.map((d, i) => <li key={i}>{d}</li>)}</ul>
            </div>
          ) : null}
          {task.requiredEvidence.length ? (
            <div>
              <h3 className="mb-1.5 text-[13px] font-semibold text-ink-2">{t("runs.requiredEvidence")}</h3>
              <ul className="list-disc space-y-0.5 ps-5 text-[13px] text-ink-2">{task.requiredEvidence.map((d, i) => <li key={i}>{d}</li>)}</ul>
            </div>
          ) : null}
        </div>
      ) : null}
      {task.result ? (
        <div className="rounded-xl border border-line p-4">
          <h3 className="text-[13px] font-semibold text-ink-2">{t("runs.result")}</h3>
          <p className="mt-1 text-sm text-ink">{task.result.summary}</p>
          <EvidenceList evidence={task.result.evidence} className="mt-3" />
        </div>
      ) : null}
      <StepLog steps={steps} />
      {subtasks.length ? (
        <div>
          <h3 className="mb-1.5 text-[13px] font-semibold text-ink-2">{t("runs.subtasks")}</h3>
          <ul className="space-y-1">
            {subtasks.map((s) => (
              <li key={s.id}>
                <button type="button" onClick={() => void navigate({ search: { task: s.id } })} className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-start text-[13px] hover:bg-hover">
                  <span className="text-ink">{s.title}</span>
                  <TaskStatusBadge status={s.status} />
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div>
        <div className="mb-3 flex flex-wrap items-center gap-2">
          <h3 className="text-[13px] font-semibold text-ink-2">{t("runs.playback")}</h3>
          {runs.length > 1
            ? runs.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  aria-pressed={r.id === selected?.id}
                  onClick={() => void navigate({ search: { task: task.id, run: r.id } })}
                  className={cn("rounded-full border px-2.5 py-0.5 text-xs", r.id === selected?.id ? "border-accent text-accent-text" : "border-line text-ink-3")}
                >
                  {fmt.dateTime(r.startedAt)}
                </button>
              ))
            : null}
        </div>
        {selected ? <Playback key={selected.id} runId={selected.id} /> : <EmptyState title={t("runs.noRuns")} />}
      </div>
    </div>
  );
}

const RUN_FILTERS = ["all", "running", "paused", "succeeded", "failed", "stopped"] as const;

/** Every run, also chat turns without a task (GET /runs), filterable by agent and status. */
function RunsView({ runId }: { runId?: string }) {
  const { t, fmt } = useI18n();
  const navigate = useNavigate({ from: "/runs" });
  const [agentId, setAgentId] = useState("");
  const [status, setStatus] = useState<(typeof RUN_FILTERS)[number]>("all");
  const agents = useApiQuery("listAgents");
  const runs = useApiQuery("listRuns", { query: { ...(agentId ? { agentId } : {}), ...(status !== "all" ? { status } : {}), limit: 100 } });
  const selected = runId ?? runs.data?.[0]?.id;
  return (
    <div className="grid gap-8 lg:grid-cols-[340px_minmax(0,1fr)]">
      <div className="min-w-0 space-y-3">
        <div className="flex flex-wrap gap-2">
          <NativeSelect value={agentId} onChange={(e) => setAgentId(e.target.value)} aria-label={t("runs.agentFilter")} className="w-auto">
            <option value="">{t("common.all")}</option>
            {agents.data?.map(({ agent }) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </NativeSelect>
          <NativeSelect value={status} onChange={(e) => setStatus(e.target.value as (typeof RUN_FILTERS)[number])} aria-label={t("runs.statusFilter")} className="w-auto">
            {RUN_FILTERS.map((f) => <option key={f} value={f}>{f === "all" ? t("common.all") : t(`runStatus.${f}`)}</option>)}
          </NativeSelect>
        </div>
        {runs.isLoading ? <LoadingRows rows={6} /> : null}
        {runs.isError ? <ErrorState error={runs.error} onRetry={() => void runs.refetch()} /> : null}
        {runs.data && !runs.data.length ? <EmptyState title={t("runs.noRuns")} /> : null}
        <ul className="space-y-1">
          {runs.data?.map((r) => (
            <li key={r.id}>
              <button
                type="button"
                onClick={() => void navigate({ search: { view: "runs", run: r.id } })}
                aria-current={r.id === selected ? "true" : undefined}
                className={cn("w-full rounded-lg px-3 py-2.5 text-start transition-colors hover:bg-hover", r.id === selected && "bg-surface shadow-[0_0_0_1px_var(--line)]")}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="truncate text-[13px] font-medium text-ink">{agentName(agents.data, r.agentId)}</span>
                  <Badge tone={r.status === "failed" ? "danger" : r.status === "running" ? "accent" : "neutral"}>{t(`runStatus.${r.status}`)}</Badge>
                </span>
                <span className="mt-0.5 block truncate text-xs text-ink-3">
                  {r.taskId ? t("runs.forTask") : r.threadId ? t("runs.chatTurn") : ""} · {fmt.relative(r.startedAt)} · {fmt.money(r.usage.costUsd)}
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="min-w-0">{selected ? <Playback key={selected} runId={selected} /> : null}</div>
    </div>
  );
}

export function RunsScreen() {
  const { t, fmt } = useI18n();
  const search = useSearch({ from: "/runs" });
  const navigate = useNavigate({ from: "/runs" });
  const [filter, setFilter] = useState<Filter>("all");
  const view = search.view ?? (search.run && !search.task ? "runs" : "tasks");
  const tasks = useApiQuery("listTasks");
  const agents = useApiQuery("listAgents");
  const list = (tasks.data ?? []).filter((x) => !FILTERS[filter] || FILTERS[filter]!.includes(x.status));
  const selectedId = search.task ?? list[0]?.id;

  return (
    <Page wide>
      <PageHeader title={t("runs.title")} description={t("runs.description")} />
      <div className="mb-5 flex gap-1" role="tablist" aria-label={t("runs.view")}>
        {(["tasks", "runs"] as const).map((v) => (
          <button
            key={v}
            type="button"
            role="tab"
            aria-selected={view === v}
            onClick={() => void navigate({ search: { view: v } })}
            className={cn("rounded-lg px-3 py-1.5 text-[13px]", view === v ? "bg-surface font-medium text-ink shadow-[0_0_0_1px_var(--line)]" : "text-ink-3 hover:text-ink")}
          >
            {t(`runs.view_${v}`)}
          </button>
        ))}
      </div>
      {view === "runs" ? <RunsView {...(search.run ? { runId: search.run } : {})} /> : null}
      {view === "tasks" && tasks.isError ? <ErrorState error={tasks.error} onRetry={() => void tasks.refetch()} /> : null}
      {view === "tasks" ? (
      <div className="grid gap-8 lg:grid-cols-[340px_minmax(0,1fr)]">
        <div className="min-w-0">
          <div className="mb-3 flex flex-wrap gap-1" role="group" aria-label={t("runs.filter")}>
            {(Object.keys(FILTERS) as Filter[]).map((f) => (
              <button
                key={f}
                type="button"
                aria-pressed={filter === f}
                onClick={() => setFilter(f)}
                className={cn("rounded-full px-3 py-1 text-[13px]", filter === f ? "bg-ink text-bg" : "text-ink-3 hover:bg-hover hover:text-ink")}
              >
                {t(`runs.filter_${f}`)}
              </button>
            ))}
          </div>
          {tasks.isLoading ? <LoadingRows rows={6} /> : null}
          {tasks.data && !list.length ? <EmptyState title={t("runs.empty")} /> : null}
          <ul className="space-y-1">
            {list.map((task) => (
              <li key={task.id}>
                <button
                  type="button"
                  onClick={() => void navigate({ search: { task: task.id } })}
                  aria-current={task.id === selectedId ? "true" : undefined}
                  className={cn("w-full rounded-lg px-3 py-2.5 text-start transition-colors hover:bg-hover", task.id === selectedId && "bg-surface shadow-[0_0_0_1px_var(--line)]")}
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="truncate text-[13px] font-medium text-ink">{task.title}</span>
                    {task.result ? <OutcomeBadge outcome={task.result.outcome} /> : <TaskStatusBadge status={task.status} />}
                  </span>
                  <span className="mt-0.5 block text-xs text-ink-3">
                    {agentName(agents.data, task.ownerAgentId)} · {fmt.relative(task.updatedAt)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div className="min-w-0">{selectedId ? <TaskDetail key={selectedId} taskId={selectedId} {...(search.run ? { runId: search.run } : {})} /> : null}</div>
      </div>
      ) : null}
    </Page>
  );
}
