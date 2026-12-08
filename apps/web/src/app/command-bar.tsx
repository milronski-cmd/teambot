import { useCallback, useEffect, useState } from "react";
import { Command } from "cmdk";
import { useNavigate } from "@tanstack/react-router";
import { ArrowRight, ListPlus, Languages, MessageSquare, Moon, UserPlus } from "lucide-react";
import { useApiMutation, useApiQuery, useServices } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { useTheme } from "../lib/theme.tsx";
import { AgentAvatar } from "../components/common.tsx";
import { toast } from "../components/toaster.tsx";
import { NAV } from "./nav.ts";

export function useCommandBar() {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return { open, setOpen };
}

const itemClass =
  "flex h-10 cursor-pointer items-center gap-3 rounded-lg px-3 text-sm text-ink-2 data-[selected=true]:bg-hover data-[selected=true]:text-ink [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-ink-3";
const groupClass = "px-2 pb-2 [&_[cmdk-group-heading]]:px-3 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:pt-3 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:text-ink-3";

/** Ctrl+K: ask the chief of staff, hand in a task, jump anywhere. */
export function CommandBar({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const { t, locale, setLocale } = useI18n();
  const { resolved, setPref } = useTheme();
  const { replies } = useServices();
  const navigate = useNavigate();
  const [text, setText] = useState("");
  const agents = useApiQuery("listAgents", undefined, { enabled: open });
  const chief = agents.data?.find((x) => x.agent.isChiefOfStaff)?.agent;

  const close = useCallback(() => {
    onOpenChange(false);
    setText("");
  }, [onOpenChange]);

  const chat = useApiMutation("chat", {
    invalidate: ["threads"],
    onSuccess: (res) => {
      replies.bindRun(res.run.id, res.threadId);
      void navigate({ to: "/chat", search: { thread: res.threadId } });
    },
    onError: (err) => toast({ title: t("chat.sendFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const submit = useApiMutation("submitTask", {
    invalidate: ["listTasks", "today"],
    onSuccess: (task) => {
      toast({ title: t("command.taskCreated"), body: task.title, tone: "success" });
      void navigate({ to: "/runs", search: { task: task.id } });
    },
    onError: (err) => toast({ title: t("command.taskFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });

  const trimmed = text.trim();
  const go = (fn: () => void) => () => {
    fn();
    close();
  };

  return (
    <Command.Dialog
      open={open}
      onOpenChange={(v) => (v ? onOpenChange(true) : close())}
      label={t("command.label")}
      overlayClassName="fixed inset-0 z-40 bg-black/30 dark:bg-black/50"
      contentClassName="fixed start-1/2 top-[14vh] z-50 w-[calc(100%-2rem)] max-w-xl -translate-x-1/2 overflow-hidden rounded-xl border border-line bg-surface shadow-float rtl:translate-x-1/2"
    >
      <Command.Input
        value={text}
        onValueChange={setText}
        placeholder={t("command.placeholder")}
        className="h-12 w-full border-b border-line bg-transparent px-4 text-[15px] text-ink placeholder:text-ink-3 focus:outline-none"
      />
      <Command.List className="max-h-[60vh] overflow-y-auto">
        <Command.Empty className="px-4 py-6 text-center text-sm text-ink-3">{t("command.empty")}</Command.Empty>
        {trimmed ? (
          <Command.Group heading={t("command.ask")} className={groupClass} forceMount>
            <Command.Item value={`__ask ${trimmed}`} forceMount className={itemClass} onSelect={go(() => chat.mutate({ body: { text: trimmed } }))}>
              <MessageSquare aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                {t("command.askChief", { name: chief?.name ?? t("command.chief") })} <span className="text-ink">“{trimmed}”</span>
              </span>
              <ArrowRight aria-hidden="true" />
            </Command.Item>
            <Command.Item value={`__task ${trimmed}`} forceMount className={itemClass} onSelect={go(() => submit.mutate({ body: { text: trimmed, attachments: [] } }))}>
              <ListPlus aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">
                {t("command.newTask")} <span className="text-ink">“{trimmed}”</span>
              </span>
            </Command.Item>
          </Command.Group>
        ) : null}
        <Command.Group heading={t("command.goTo")} className={groupClass}>
          {NAV.map((n) => (
            <Command.Item key={n.to} value={t(n.label)} className={itemClass} onSelect={go(() => void navigate({ to: n.to }))}>
              <n.icon aria-hidden="true" />
              {t(n.label)}
            </Command.Item>
          ))}
        </Command.Group>
        {agents.data?.length ? (
          <Command.Group heading={t("command.agents")} className={groupClass}>
            {agents.data.map(({ agent }) => (
              <Command.Item
                key={agent.id}
                value={`${agent.name} ${agent.role}`}
                className={itemClass}
                onSelect={go(() => void navigate({ to: "/team", search: { agent: agent.id } }))}
              >
                <AgentAvatar agent={agent} size="sm" />
                <span className="flex-1">{agent.name}</span>
                <span className="text-xs text-ink-3">{agent.role}</span>
              </Command.Item>
            ))}
          </Command.Group>
        ) : null}
        <Command.Group heading={t("command.actions")} className={groupClass}>
          <Command.Item value={t("team.newAgent")} className={itemClass} onSelect={go(() => void navigate({ to: "/team", search: { create: true } }))}>
            <UserPlus aria-hidden="true" />
            {t("team.newAgent")}
          </Command.Item>
          <Command.Item value={resolved === "dark" ? t("theme.toLight") : t("theme.toDark")} className={itemClass} onSelect={go(() => setPref(resolved === "dark" ? "light" : "dark"))}>
            <Moon aria-hidden="true" />
            {resolved === "dark" ? t("theme.toLight") : t("theme.toDark")}
          </Command.Item>
          <Command.Item value={t("language.switch")} className={itemClass} onSelect={go(() => setLocale(locale === "nl" ? "en" : "nl"))}>
            <Languages aria-hidden="true" />
            {t("language.switch")}
          </Command.Item>
        </Command.Group>
      </Command.List>
    </Command.Dialog>
  );
}
