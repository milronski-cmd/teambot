import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { ArrowUp, Navigation, Plus, Square, WifiOff } from "lucide-react";
import type { AgentDefinition, Message } from "@teambot/contracts";
import { useApiMutation, useApiQuery, useLiveReplies, useServices } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { cn } from "../lib/cn.ts";
import { AgentAvatar, EmptyState, ErrorState, LoadingRows } from "../components/common.tsx";
import { Markdown } from "../components/markdown.tsx";
import { MessageCards } from "../components/message-cards.tsx";
import { Button } from "../components/ui/button.tsx";
import { NativeSelect } from "../components/ui/input.tsx";
import { toast } from "../components/toaster.tsx";

function UserBubble({ m }: { m: Message }) {
  return (
    <div className="flex justify-end">
      <div className="max-w-[80%] whitespace-pre-wrap rounded-2xl rounded-ee-md bg-accent-soft px-4 py-2.5 text-sm text-ink">{m.text}</div>
    </div>
  );
}

function AgentMessage({ agent, text, cards, streaming, gapped, at, threadId }: { agent?: AgentDefinition; text: string; cards?: Message["cards"]; streaming?: boolean; gapped?: boolean; at?: string; threadId?: string }) {
  const { t, fmt } = useI18n();
  return (
    <div className="flex gap-3">
      {agent ? <AgentAvatar agent={agent} className="mt-0.5" /> : <span className="size-8" />}
      <div className="min-w-0 flex-1">
        <p className="mb-1 text-xs text-ink-3">
          <span className="font-medium text-ink-2">{agent?.name}</span>
          {at ? <> · {fmt.time(at)}</> : null}
          {streaming ? <span className="ms-2 inline-block size-1.5 rounded-full bg-accent align-middle animate-breathe" aria-label={t("chat.typing")} /> : null}
        </p>
        <Markdown text={text} streaming={!!streaming} />
        {gapped ? (
          <p className="mt-2 flex items-center gap-1.5 text-xs text-ink-3">
            <WifiOff className="size-3.5" aria-hidden="true" />
            {t("chat.gapped")}
          </p>
        ) : null}
        {cards ? <MessageCards cards={cards} {...(threadId ? { threadId } : {})} /> : null}
      </div>
    </div>
  );
}

function Transcript({ threadId, agents }: { threadId: string; agents: AgentDefinition[] }) {
  const { t } = useI18n();
  const messages = useApiQuery("messages", { params: { id: threadId } });
  const live = useLiveReplies(threadId);
  const end = useRef<HTMLDivElement>(null);
  const byId = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const saved = new Set(messages.data?.map((m) => m.id));
  const savedRuns = new Set(messages.data?.flatMap((m) => (m.runId ? [m.runId] : [])));
  const liveText = live.map((l) => l.text).join("");
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [messages.data?.length, liveText.length]);

  if (messages.isLoading) return <LoadingRows rows={3} className="p-6" />;
  if (messages.isError) return <div className="p-6"><ErrorState error={messages.error} onRetry={() => void messages.refetch()} /></div>;
  return (
    <div className="mx-auto w-full max-w-3xl space-y-6 px-5 py-6" role="log" aria-live="polite" aria-label={t("chat.transcript")}>
      {messages.data?.map((m) =>
        m.role === "user" ? (
          <UserBubble key={m.id} m={m} />
        ) : m.role === "system" ? (
          <p key={m.id} className="text-center text-xs text-ink-3">{m.text}</p>
        ) : (
          <AgentMessage key={m.id} agent={m.agentId ? byId.get(m.agentId) : undefined} text={m.text} cards={m.cards} at={m.at} threadId={threadId} />
        ),
      )}
      {live
        .filter((l) => !saved.has(l.messageId) && !savedRuns.has(l.runId))
        .map((l) => (
          <AgentMessage key={l.messageId} agent={l.agentId ? byId.get(l.agentId) : undefined} text={l.text} streaming={!l.done} gapped={l.gapped} />
        ))}
      <div ref={end} />
    </div>
  );
}

function Composer({ threadId, agentId, chiefId }: { threadId?: string; agentId?: string; chiefId?: string }) {
  const { t } = useI18n();
  const { replies } = useServices();
  const navigate = useNavigate();
  const [text, setText] = useState("");
  const [target, setTarget] = useState<string | undefined>(agentId);
  const agents = useApiQuery("listAgents");
  const live = useLiveReplies(threadId);
  const streaming = live.find((l) => !l.done);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), [threadId]);

  const chat = useApiMutation("chat", {
    invalidate: ["threads"],
    onSuccess: (res) => {
      replies.bindRun(res.run.id, res.threadId);
      if (res.threadId !== threadId) void navigate({ to: "/chat", search: { thread: res.threadId } });
    },
    onError: (err) => toast({ title: t("chat.sendFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const stop = useApiMutation("stopRun", {
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const steer = useApiMutation("steer", {
    onSuccess: () => toast({ title: t("runs.steered"), tone: "success" }),
    onError: (err) => toast({ title: t("runs.steerFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });

  const send = () => {
    const value = text.trim();
    if (!value || chat.isPending) return;
    if (streaming) {
      steer.mutate({ params: { id: streaming.runId }, body: { text: value } }, { onError: () => setText((cur) => cur || value) });
      setText("");
      return;
    }
    const body: { text: string; threadId?: string; agentId?: string } = { text: value };
    if (threadId) body.threadId = threadId;
    else if (target && target !== chiefId) body.agentId = target;
    chat.mutate({ body }, { onError: () => setText((cur) => cur || value) });
    setText("");
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div className="border-t border-line bg-bg px-5 py-4">
      <div className="mx-auto max-w-3xl">
        {!threadId && agents.data ? (
          <label className="mb-2 flex items-center gap-2 text-xs text-ink-3">
            {t("chat.to")}
            <NativeSelect value={target ?? chiefId ?? ""} onChange={(e) => setTarget(e.target.value)} className="h-8 w-auto text-[13px]">
              {agents.data.map(({ agent }) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name} · {agent.role}
                </option>
              ))}
            </NativeSelect>
          </label>
        ) : null}
        <div className="flex items-end gap-2 rounded-2xl border border-line bg-surface p-2 focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/20">
          <label htmlFor="chat-input" className="sr-only">
            {t("chat.placeholder")}
          </label>
          <textarea
            id="chat-input"
            ref={ref}
            rows={1}
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={onKey}
            placeholder={streaming ? t("chat.steerPlaceholder") : t("chat.placeholder")}
            className="max-h-48 min-h-9 flex-1 resize-none bg-transparent px-2 py-2 text-sm text-ink placeholder:text-ink-3 focus:outline-none"
            style={{ fieldSizing: "content" } as React.CSSProperties}
          />
          {streaming ? (
            <>
              {text.trim() ? (
                <Button variant="primary" size="icon" onClick={send} disabled={steer.isPending} aria-label={t("runs.steer")} title={t("runs.steer")}>
                  <Navigation aria-hidden="true" />
                </Button>
              ) : null}
              <Button variant="secondary" size="icon" onClick={() => stop.mutate({ params: { id: streaming.runId } })} aria-label={t("chat.stop")} title={t("chat.stop")}>
                <Square className="fill-current" aria-hidden="true" />
              </Button>
            </>
          ) : (
            <Button variant="primary" size="icon" onClick={send} disabled={!text.trim() || chat.isPending} aria-label={t("chat.send")} title={t("chat.send")}>
              <ArrowUp aria-hidden="true" />
            </Button>
          )}
        </div>
        <p className="mt-1.5 px-1 text-[11px] text-ink-3">{t("chat.hint")}</p>
      </div>
    </div>
  );
}

export function ChatScreen() {
  const { t, fmt } = useI18n();
  const search = useSearch({ from: "/chat" });
  const threads = useApiQuery("threads");
  const agents = useApiQuery("listAgents");
  const agentList = agents.data?.map((x) => x.agent) ?? [];
  const chief = agentList.find((a) => a.isChiefOfStaff);
  const thread = threads.data?.find((x) => x.id === search.thread);
  const threadAgent = agentList.find((a) => a.id === (thread?.agentId ?? search.agent ?? chief?.id));

  return (
    <div className="flex h-full min-h-0">
      <aside className="hidden w-64 shrink-0 flex-col border-e border-line lg:flex" aria-label={t("chat.threads")}>
        <div className="flex items-center justify-between px-4 pb-2 pt-5">
          <h1 className="text-sm font-semibold text-ink">{t("nav.chat")}</h1>
          <Link to="/chat" search={{}} className="inline-flex size-8 items-center justify-center rounded-lg text-ink-2 hover:bg-hover" aria-label={t("chat.new")} title={t("chat.new")}>
            <Plus className="size-4" aria-hidden="true" />
          </Link>
        </div>
        <nav className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-4">
          {threads.data?.map((th) => {
            const a = agentList.find((x) => x.id === th.agentId);
            return (
              <Link
                key={th.id}
                to="/chat"
                search={{ thread: th.id }}
                className={cn("flex items-center gap-2.5 rounded-lg px-2.5 py-2 hover:bg-hover", th.id === search.thread && "bg-hover")}
                aria-current={th.id === search.thread ? "page" : undefined}
              >
                {a ? <AgentAvatar agent={a} size="sm" /> : null}
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[13px] text-ink">{th.title}</span>
                  <span className="block text-[11px] text-ink-3">{fmt.relative(th.updatedAt)}</span>
                </span>
              </Link>
            );
          })}
        </nav>
      </aside>
      <section className="flex min-w-0 flex-1 flex-col" aria-label={thread?.title ?? t("chat.new")}>
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-line px-5">
          {threadAgent ? <AgentAvatar agent={threadAgent} size="sm" /> : null}
          <div className="min-w-0">
            <p className="truncate text-sm font-semibold text-ink">{thread?.title ?? t("chat.newWith", { name: threadAgent?.name ?? "" })}</p>
            {threadAgent ? <p className="truncate text-xs text-ink-3">{threadAgent.role}</p> : null}
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto">
          {search.thread ? (
            <Transcript threadId={search.thread} agents={agentList} />
          ) : (
            <div className="mx-auto max-w-xl px-5 py-16">
              <EmptyState title={t("chat.emptyTitle", { name: chief?.name ?? "" })} body={t("chat.emptyBody")} />
            </div>
          )}
        </div>
        <Composer key={search.thread ?? "new"} {...(search.thread ? { threadId: search.thread } : {})} {...(search.agent ? { agentId: search.agent } : {})} {...(chief ? { chiefId: chief.id } : {})} />
      </section>
    </div>
  );
}
