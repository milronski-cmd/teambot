import { useState } from "react";
import { CheckCircle2, Lightbulb, MessageCircleQuestion, Send } from "lucide-react";
import type { LearningProposal, Message } from "@teambot/contracts";
import { useApiMutation, useApiQuery, useServices } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { AgentAvatar, EmptyState, ErrorState, LoadingRows, PageHeader, Section, agentName } from "../components/common.tsx";
import { ApprovalItem } from "../components/approval.tsx";
import { Badge, type BadgeTone } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { toast } from "../components/toaster.tsx";
import type { LearningAction } from "@teambot/contracts";

function QuestionItem({ q, agents }: { q: Message; agents: Parameters<typeof agentName>[0] }) {
  const { t, fmt } = useI18n();
  const { replies } = useServices();
  const [text, setText] = useState("");
  const chat = useApiMutation("chat", {
    invalidate: ["today", "messages"],
    onSuccess: (res) => {
      replies.bindRun(res.run.id, res.threadId);
      toast({ title: t("inbox.answerSent"), tone: "success" });
      setText("");
    },
    onError: (err) => toast({ title: t("chat.sendFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  return (
    <article className="rounded-xl border border-line bg-surface p-4">
      <p className="flex items-center gap-2 text-xs text-ink-3">
        <MessageCircleQuestion className="size-4 text-warning-text" aria-hidden="true" />
        {t("today.questionFrom", { name: agentName(agents, q.agentId) })} · {fmt.relative(q.at)}
      </p>
      <p className="mt-1.5 whitespace-pre-line text-base text-ink">{q.text}</p>
      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) chat.mutate({ body: { text: text.trim(), threadId: q.threadId } });
        }}
      >
        <Input value={text} onChange={(e) => setText(e.target.value)} placeholder={t("inbox.answerPlaceholder")} aria-label={t("inbox.answerPlaceholder")} />
        <Button type="submit" variant="primary" disabled={!text.trim() || chat.isPending}>
          <Send aria-hidden="true" />
          {t("inbox.send")}
        </Button>
      </form>
    </article>
  );
}

const TEST_TONE: Record<LearningProposal["testResult"], BadgeTone> = { "not-run": "neutral", passed: "success", failed: "danger" };

export function LearningItem({ p, actions = true }: { p: LearningProposal; actions?: boolean }) {
  const { t, fmt } = useI18n();
  const agents = useApiQuery("listAgents");
  const agent = agents.data?.find((x) => x.agent.id === p.agentId)?.agent;
  const act = useApiMutation("learningAction", {
    invalidate: ["learning"],
    onSuccess: (r) => toast({ title: t(`learningStatus.${r.status}`), body: r.title, tone: "success" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const send = (action: LearningAction) => act.mutate({ params: { id: p.id, action } });
  return (
    <article className="rounded-xl border border-line bg-surface p-4">
      <div className="flex items-start gap-3">
        {agent ? <AgentAvatar agent={agent} /> : <Lightbulb className="size-5 text-ink-3" aria-hidden="true" />}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-ink">{p.title}</h3>
            <Badge tone="outline">{t(`learningKind.${p.kind}`)}</Badge>
            <Badge tone={TEST_TONE[p.testResult]}>{t(`testResult.${p.testResult}`)}</Badge>
            {p.status !== "proposed" ? <Badge tone={p.status === "active" ? "success" : p.status === "shadow" ? "accent" : "neutral"}>{t(`learningStatus.${p.status}`)}</Badge> : null}
          </div>
          <p className="mt-0.5 text-xs text-ink-3">
            {agent?.name ?? p.agentId} · {fmt.relative(p.createdAt)}
          </p>
          <p className="mt-2 text-sm text-ink-2">{p.rationale}</p>
          <pre className="mt-2 max-h-40 overflow-auto rounded-lg bg-sunken px-3 py-2 font-mono text-xs text-ink-2">{p.diff}</pre>
          {actions && p.status === "proposed" ? (
            <div className="mt-3 flex gap-2">
              <Button size="sm" variant="primary" onClick={() => send("approve")} disabled={act.isPending}>
                {t("learning.approve")}
              </Button>
              <Button size="sm" onClick={() => send("reject")} disabled={act.isPending}>
                {t("learning.reject")}
              </Button>
            </div>
          ) : null}
          {actions && (p.status === "active" || p.status === "shadow") ? (
            <div className="mt-3 flex gap-2">
              <Button size="sm" onClick={() => send("rollback")} disabled={act.isPending}>
                {t("learning.rollback")}
              </Button>
            </div>
          ) : null}
        </div>
      </div>
    </article>
  );
}

export function InboxScreen() {
  const { t } = useI18n();
  const approvals = useApiQuery("approvals");
  const recent = useApiQuery("approvals", { query: { status: "decided", limit: 5 } });
  const today = useApiQuery("today");
  const learning = useApiQuery("learning");
  const pending = approvals.data?.filter((a) => a.status === "pending") ?? [];
  const decided = recent.data ?? [];
  const questions = today.data?.questions ?? [];
  const proposals = learning.data?.filter((p) => p.status === "proposed") ?? [];
  const settled = approvals.isSuccess && learning.isSuccess && today.isSuccess;
  const failed = [approvals, today, learning].find((q) => q.isError);
  const nothing = settled && pending.length + questions.length + proposals.length === 0;

  return (
    <Page>
      <PageHeader title={t("inbox.title")} description={t("inbox.description")} />
      {failed ? <ErrorState error={failed.error} onRetry={() => void Promise.all([approvals, today, learning].filter((q) => q.isError).map((q) => q.refetch()))} /> : null}
      {nothing ? <EmptyState icon={CheckCircle2} title={t("inbox.empty")} body={t("inbox.emptyBody")} className="mb-10" /> : null}
      <div className="space-y-10">
        {approvals.isLoading ? <LoadingRows rows={3} /> : null}
        {pending.length ? (
          <Section title={t("inbox.approvals", { count: pending.length })} id="inbox-approvals">
            <div className="space-y-3">
              {pending.map((a) => (
                <ApprovalItem key={a.id} approval={a} />
              ))}
            </div>
          </Section>
        ) : null}
        {questions.length ? (
          <Section title={t("inbox.questions", { count: questions.length })} id="inbox-questions">
            <div className="space-y-3">
              {questions.map((q) => (
                <QuestionItem key={q.id} q={q} agents={today.data?.agents} />
              ))}
            </div>
          </Section>
        ) : null}
        {proposals.length ? (
          <Section title={t("inbox.learning", { count: proposals.length })} id="inbox-learning">
            <div className="space-y-3">
              {proposals.map((p) => (
                <LearningItem key={p.id} p={p} />
              ))}
            </div>
          </Section>
        ) : null}
        {decided.length ? (
          <Section title={t("inbox.decided")} id="inbox-decided">
            <div className="space-y-3 opacity-80">
              {decided.map((a) => (
                <ApprovalItem key={a.id} approval={a} compact />
              ))}
            </div>
          </Section>
        ) : null}
      </div>
    </Page>
  );
}
