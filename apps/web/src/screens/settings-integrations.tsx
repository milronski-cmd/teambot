import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { ExternalLink, Mail, MessageCircle, Pencil, Plug, Plus, Trash2 } from "lucide-react";
import type { ChannelSettings, ChannelStatus, McpServerConfig, McpServerStatus, Settings } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { cn } from "../lib/cn.ts";
import { EmptyState, ErrorState, LoadingRows, Section } from "../components/common.tsx";
import { Badge, type BadgeTone } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogContent } from "../components/ui/dialog.tsx";
import { Input, Label, NativeSelect } from "../components/ui/input.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { toast } from "../components/toaster.tsx";
import { Pairing, useSaveSettings } from "./settings.tsx";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const CHANNEL_TONE: Record<ChannelStatus["state"], BadgeTone> = { running: "success", stopped: "neutral", error: "danger" };

type Telegram = NonNullable<ChannelSettings["telegram"]>;
type Email = NonNullable<ChannelSettings["email"]>;

function LoginSelect({ id, value, onChange, filter }: { id: string; value: string | undefined; onChange: (v: string | undefined) => void; filter?: (l: { service: string; kind: string }) => boolean }) {
  const { t } = useI18n();
  const logins = useApiQuery("logins");
  const options = (logins.data ?? []).filter((l) => !filter || filter(l) || l.id === value);
  return (
    <NativeSelect id={id} value={value ?? ""} onChange={(e) => onChange(e.target.value || undefined)}>
      <option value="">{t("channels.noLogin")}</option>
      {options.map((l) => (
        <option key={l.id} value={l.id}>
          {l.label}
        </option>
      ))}
    </NativeSelect>
  );
}

function TelegramForm({ settings }: { settings: Settings }) {
  const { t } = useI18n();
  const save = useSaveSettings();
  const [draft, setDraft] = useState<Telegram>(() => settings.channels.telegram ?? { enabled: false, takesNotifications: true });
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({ body: { ...settings, channels: { ...settings.channels, telegram: draft } } });
      }}
    >
      <label className="flex items-center justify-between gap-2 text-sm text-ink-2">
        {t("channels.telegramEnabled")}
        <Switch checked={draft.enabled} onCheckedChange={(v) => setDraft({ ...draft, enabled: v })} aria-label={t("channels.telegramEnabled")} />
      </label>
      <div className="space-y-1.5">
        <Label htmlFor="tg-login">{t("channels.botLogin")}</Label>
        <LoginSelect id="tg-login" value={draft.loginId} onChange={(loginId) => setDraft({ ...draft, ...(loginId ? { loginId } : { loginId: undefined }) })} filter={(l) => l.service === "telegram"} />
        <p className="text-xs text-ink-3">
          {t("channels.botLoginHelp")}{" "}
          <Link to="/logins" className="text-accent-text hover:underline">
            {t("nav.logins")}
          </Link>
        </p>
      </div>
      <label className="flex items-center justify-between gap-2 text-sm text-ink-2">
        {t("channels.takesNotifications")}
        <Switch checked={draft.takesNotifications} onCheckedChange={(v) => setDraft({ ...draft, takesNotifications: v })} aria-label={t("channels.takesNotifications")} />
      </label>
      <Button type="submit" disabled={save.isPending || (draft.enabled && !draft.loginId)}>{t("common.save")}</Button>
    </form>
  );
}

function EmailForm({ settings }: { settings: Settings }) {
  const { t } = useI18n();
  const save = useSaveSettings();
  const [draft, setDraft] = useState<Email>(() => settings.channels.email ?? { enabled: false, address: "", smtp: { host: "", port: 587, loginId: "" }, takesNotifications: false });
  const [imap, setImap] = useState(!!draft.imap);
  const imapConf = draft.imap ?? { host: "", port: 993, loginId: draft.smtp.loginId };
  const valid = !!draft.address.trim() && !!draft.smtp.host.trim() && !!draft.smtp.loginId && (!imap || (!!imapConf.host.trim() && !!imapConf.loginId));
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        const { imap: _old, ...rest } = draft;
        const email: Email = imap ? { ...rest, imap: imapConf } : rest;
        save.mutate({ body: { ...settings, channels: { ...settings.channels, email } } });
      }}
    >
      <label className="flex items-center justify-between gap-2 text-sm text-ink-2">
        {t("channels.emailEnabled")}
        <Switch checked={draft.enabled} onCheckedChange={(v) => setDraft({ ...draft, enabled: v })} aria-label={t("channels.emailEnabled")} />
      </label>
      <div className="space-y-1.5">
        <Label htmlFor="em-address">{t("channels.address")}</Label>
        <Input id="em-address" type="email" value={draft.address} onChange={(e) => setDraft({ ...draft, address: e.target.value })} placeholder="agents@example.com" />
      </div>
      <fieldset className="grid gap-3 sm:grid-cols-[1fr_100px_1fr]">
        <legend className="mb-1 text-sm font-medium text-ink-2">SMTP</legend>
        <Input aria-label={t("channels.smtpHost")} value={draft.smtp.host} onChange={(e) => setDraft({ ...draft, smtp: { ...draft.smtp, host: e.target.value } })} placeholder="smtp.example.com" />
        <Input aria-label={t("channels.smtpPort")} type="number" value={draft.smtp.port} onChange={(e) => setDraft({ ...draft, smtp: { ...draft.smtp, port: Number(e.target.value) || 587 } })} />
        <LoginSelect id="em-smtp-login" value={draft.smtp.loginId || undefined} onChange={(loginId) => setDraft({ ...draft, smtp: { ...draft.smtp, loginId: loginId ?? "" } })} filter={(l) => l.kind === "password"} />
      </fieldset>
      <label className="flex items-center justify-between gap-2 text-sm text-ink-2">
        {t("channels.imapEnabled")}
        <Switch checked={imap} onCheckedChange={setImap} aria-label={t("channels.imapEnabled")} />
      </label>
      {imap ? (
        <fieldset className="grid gap-3 sm:grid-cols-[1fr_100px_1fr]">
          <legend className="mb-1 text-sm font-medium text-ink-2">IMAP</legend>
          <Input aria-label={t("channels.imapHost")} value={imapConf.host} onChange={(e) => setDraft({ ...draft, imap: { ...imapConf, host: e.target.value } })} placeholder="imap.example.com" />
          <Input aria-label={t("channels.imapPort")} type="number" value={imapConf.port} onChange={(e) => setDraft({ ...draft, imap: { ...imapConf, port: Number(e.target.value) || 993 } })} />
          <LoginSelect id="em-imap-login" value={imapConf.loginId || undefined} onChange={(loginId) => setDraft({ ...draft, imap: { ...imapConf, loginId: loginId ?? "" } })} filter={(l) => l.kind === "password"} />
        </fieldset>
      ) : null}
      <label className="flex items-center justify-between gap-2 text-sm text-ink-2">
        {t("channels.takesNotifications")}
        <Switch checked={draft.takesNotifications} onCheckedChange={(v) => setDraft({ ...draft, takesNotifications: v })} aria-label={t("channels.emailNotifications")} />
      </label>
      <Button type="submit" disabled={save.isPending || (draft.enabled && !valid)}>{t("common.save")}</Button>
    </form>
  );
}

function Senders() {
  const { t, fmt } = useI18n();
  const senders = useApiQuery("channelSenders");
  const revoke = useApiMutation("revokeSender", {
    invalidate: ["channelSenders"],
    onSuccess: () => toast({ title: t("channels.senderRevoked"), tone: "success" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
  return (
    <Section title={t("channels.senders")} id="senders">
      <p className="mb-3 text-xs text-ink-3">{t("channels.sendersHelp")}</p>
      <Pairing purpose="channel-sender" />
      {senders.isLoading ? <LoadingRows rows={2} /> : null}
      {senders.isError ? <ErrorState error={senders.error} onRetry={() => void senders.refetch()} /> : null}
      {senders.data && !senders.data.length ? <p className="mt-3 text-sm text-ink-3">{t("channels.noSenders")}</p> : null}
      <ul className="mt-3 divide-y divide-line rounded-xl border border-line bg-surface empty:hidden">
        {senders.data?.map((s) => (
          <li key={`${s.channel}:${s.senderId}`} className={cn("flex items-center gap-3 px-4 py-3", s.revoked && "opacity-60")}>
            <MessageCircle className="size-4 text-ink-3" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="text-base text-ink">
                {s.displayName ?? s.senderId} <span className="text-xs text-ink-3">· {t(`channelKind.${s.channel}`)}</span>
              </p>
              <p className="text-xs text-ink-3">
                {t(`senderRole.${s.role}`)} · {t("devices.paired", { when: fmt.date(s.pairedAt) })}
              </p>
            </div>
            {s.revoked ? (
              <Badge tone="neutral">{t("devices.revokedBadge")}</Badge>
            ) : (
              <Button size="sm" variant="danger" onClick={() => revoke.mutate({ params: { channel: s.channel, senderId: s.senderId } })}>
                {t("devices.revoke")}
              </Button>
            )}
          </li>
        ))}
      </ul>
    </Section>
  );
}

export function ChannelsTab({ settings }: { settings: Settings }) {
  const { t } = useI18n();
  const status = useApiQuery("channels");
  return (
    <div className="space-y-10">
      {status.isLoading || status.isError || status.data?.length ? (
      <Section title={t("channels.status")} id="channel-status">
        {status.isLoading ? <LoadingRows rows={2} /> : null}
        {status.isError ? <ErrorState error={status.error} onRetry={() => void status.refetch()} /> : null}
        <ul className="flex flex-wrap gap-2">
          {status.data?.map((c) => (
            <li key={c.kind} className="flex items-center gap-2 rounded-lg border border-line bg-surface px-3 py-2 text-sm">
              {t(`channelKind.${c.kind}`)}
              <Badge tone={CHANNEL_TONE[c.state]}>{t(`channelState.${c.state}`)}</Badge>
              {c.error ? <span className="text-xs text-danger-text">{c.error}</span> : null}
            </li>
          ))}
        </ul>
      </Section>
      ) : null}
      <div className="grid gap-8 lg:grid-cols-2">
        <Section title={t("channelKind.telegram")} id="telegram">
          <div className="rounded-xl border border-line bg-surface p-4 shadow-raised">
            <TelegramForm settings={settings} />
          </div>
        </Section>
        <Section title={t("channelKind.email")} id="email">
          <div className="rounded-xl border border-line bg-surface p-4 shadow-raised">
            <Mail className="sr-only" aria-hidden="true" />
            <EmailForm settings={settings} />
          </div>
        </Section>
      </div>
      <Senders />
    </div>
  );
}

const MCP_TONE: Record<McpServerStatus["state"], BadgeTone> = { connected: "success", connecting: "accent", idle: "neutral", disabled: "neutral", failed: "danger", "needs-auth": "warning" };

/** Parses "a b 'c d'" into ["a", "b", "c d"] for stdio args. */
export function splitArgs(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

function McpDialog({ config, onClose }: { config?: McpServerConfig; onClose: () => void }) {
  const { t } = useI18n();
  const [id, setId] = useState(config?.id ?? "");
  const [label, setLabel] = useState(config?.label ?? "");
  const [kind, setKind] = useState<"stdio" | "http">(config?.transport.kind ?? "http");
  const [url, setUrl] = useState(config?.transport.kind === "http" ? config.transport.url : "");
  const [command, setCommand] = useState(config?.transport.kind === "stdio" ? config.transport.command : "");
  const [args, setArgs] = useState(config?.transport.kind === "stdio" ? (config.transport.args ?? []).map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ") : "");
  const [requireChange, setRequireChange] = useState(config?.requireChangeProposal === true);
  const save = useApiMutation("saveMcpServer", {
    invalidate: ["mcpServers"],
    onSuccess: (s) => {
      toast({ title: t("mcp.saved", { label: s.label }), body: t(`mcpState.${s.state}`), tone: s.state === "failed" ? "warning" : "success" });
      onClose();
    },
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
  const idOk = /^[a-z0-9][a-z0-9_-]{0,47}$/.test(id) && id !== "teambot";
  return (
    <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent title={config ? t("mcp.edit", { label: config.label }) : t("mcp.new")} description={t("mcp.help")} closeLabel={t("common.close")}>
        <form
          className="space-y-4 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            const transport: McpServerConfig["transport"] = kind === "http" ? { kind, url: url.trim() } : { kind, command: command.trim(), args: splitArgs(args) };
            const next: McpServerConfig = { ...(config ?? {}), id, label: label.trim() || id, transport, enabled: config?.enabled ?? true, requireChangeProposal: requireChange };
            save.mutate({ params: { id }, body: next });
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="mcp-id">{t("mcp.id")}</Label>
              <Input id="mcp-id" value={id} onChange={(e) => setId(e.target.value.toLowerCase())} disabled={!!config} required className="font-mono" placeholder="github" />
              {id && !idOk ? <p className="text-xs text-danger-text">{t("mcp.idInvalid")}</p> : null}
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="mcp-label">{t("mcp.label")}</Label>
              <Input id="mcp-label" value={label} onChange={(e) => setLabel(e.target.value)} />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="mcp-kind">{t("mcp.transport")}</Label>
            <NativeSelect id="mcp-kind" value={kind} onChange={(e) => setKind(e.target.value as "stdio" | "http")}>
              <option value="http">{t("mcp.http")}</option>
              <option value="stdio">{t("mcp.stdio")}</option>
            </NativeSelect>
          </div>
          {kind === "http" ? (
            <div className="space-y-1.5">
              <Label htmlFor="mcp-url">URL</Label>
              <Input id="mcp-url" type="url" value={url} onChange={(e) => setUrl(e.target.value)} required placeholder="https://example.com/mcp" />
            </div>
          ) : (
            <div className="grid gap-4 sm:grid-cols-[160px_1fr]">
              <div className="space-y-1.5">
                <Label htmlFor="mcp-cmd">{t("mcp.command")}</Label>
                <Input id="mcp-cmd" value={command} onChange={(e) => setCommand(e.target.value)} required className="font-mono" placeholder="npx" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="mcp-args">{t("mcp.args")}</Label>
                <Input id="mcp-args" value={args} onChange={(e) => setArgs(e.target.value)} className="font-mono" placeholder="-y @modelcontextprotocol/server-filesystem C:/Projecten" />
              </div>
            </div>
          )}
          <label className="flex items-center justify-between gap-2 text-sm text-ink-2">
            {t("mcp.requireChange")}
            <Switch checked={requireChange} onCheckedChange={setRequireChange} aria-label={t("mcp.requireChange")} />
          </label>
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={onClose}>{t("common.cancel")}</Button>
            <Button type="submit" variant="primary" disabled={!idOk || save.isPending || (kind === "http" ? !url.trim() : !command.trim())}>{t("common.save")}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function McpRow({ config, status, onEdit }: { config: McpServerConfig; status: McpServerStatus; onEdit: () => void }) {
  const { t, fmt } = useI18n();
  const onError = (err: unknown) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" });
  const save = useApiMutation("saveMcpServer", { invalidate: ["mcpServers"], onError });
  const remove = useApiMutation("deleteMcpServer", { invalidate: ["mcpServers"], onError });
  const signIn = useApiMutation("mcpSignIn", {
    onSuccess: (r) => {
      if (r.authorizationUrl) window.open(r.authorizationUrl, "_blank", "noopener,noreferrer");
      toast({ title: t("mcp.signInStarted"), body: t("mcp.signInBody"), tone: "info" });
    },
    onError,
  });
  return (
    <li className="px-4 py-3.5">
      <div className="flex flex-wrap items-center gap-3">
        <Plug className="size-4 text-ink-3" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-2 text-base text-ink">
            {config.label}
            <span className="font-mono text-xs text-ink-3">{config.id}</span>
            <Badge tone={MCP_TONE[status.state]}>{t(`mcpState.${status.state}`)}</Badge>
            {status.state === "connected" ? <span className="text-xs text-ink-3">{t("mcp.tools", { count: status.toolCount })}{status.deferred ? ` · ${t("mcp.deferred")}` : ""}</span> : null}
          </p>
          <p className="truncate font-mono text-2xs text-ink-3">{config.transport.kind === "http" ? config.transport.url : [config.transport.command, ...(config.transport.args ?? [])].join(" ")}</p>
          {status.error ? <p className="mt-1 text-xs text-danger-text">{status.error}</p> : null}
          {status.nextRetryAt ? <p className="text-xs text-ink-3">{t("mcp.retry", { when: fmt.time(status.nextRetryAt), attempts: status.attempts })}</p> : null}
        </div>
        {status.state === "needs-auth" ? (
          <Button size="sm" variant="primary" onClick={() => signIn.mutate({ params: { id: config.id } })} disabled={signIn.isPending}>
            <ExternalLink aria-hidden="true" />
            {t("mcp.signIn")}
          </Button>
        ) : null}
        <Switch checked={config.enabled} onCheckedChange={(v) => save.mutate({ params: { id: config.id }, body: { ...config, enabled: v } })} aria-label={t("mcp.enabled", { label: config.label })} />
        <Button size="sm" variant="ghost" onClick={onEdit} aria-label={t("mcp.edit", { label: config.label })}>
          <Pencil aria-hidden="true" />
        </Button>
        <Button size="sm" variant="ghost" onClick={() => remove.mutate({ params: { id: config.id } })} aria-label={t("mcp.remove", { label: config.label })}>
          <Trash2 aria-hidden="true" />
        </Button>
      </div>
      {status.stderr ? (
        <details className="mt-2">
          <summary className="cursor-pointer text-xs text-ink-3">{t("mcp.stderr")}</summary>
          <pre className="mt-1 max-h-40 overflow-auto rounded-lg bg-sunken px-3 py-2 font-mono text-2xs text-ink-2">{status.stderr}</pre>
        </details>
      ) : null}
    </li>
  );
}

export function McpTab() {
  const { t } = useI18n();
  const servers = useApiQuery("mcpServers");
  const [editing, setEditing] = useState<McpServerConfig | "new" | null>(null);
  return (
    <Section
      title={t("mcp.title")}
      id="mcp"
      action={
        <Button size="sm" variant="ghost" onClick={() => setEditing("new")}>
          <Plus aria-hidden="true" />
          {t("mcp.new")}
        </Button>
      }
    >
      <p className="mb-3 max-w-2xl text-xs text-ink-3">{t("mcp.intro")}</p>
      {servers.isLoading ? <LoadingRows rows={3} /> : null}
      {servers.isError ? <ErrorState error={servers.error} onRetry={() => void servers.refetch()} /> : null}
      {servers.data && !servers.data.length ? <EmptyState icon={Plug} title={t("mcp.empty")} /> : null}
      <ul className="divide-y divide-line rounded-xl border border-line bg-surface empty:hidden">
        {servers.data?.map((s) => <McpRow key={s.config.id} config={s.config} status={s.status} onEdit={() => setEditing(s.config)} />)}
      </ul>
      {editing ? <McpDialog {...(editing === "new" ? {} : { config: editing })} onClose={() => setEditing(null)} /> : null}
    </Section>
  );
}
