import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { KeyRound, LockKeyhole, Pencil, Plus } from "lucide-react";
import { loginUsableBy, newId, type AgentDefinition, type Login } from "@teambot/contracts";
import { callApi, useApiMutation, useApiQuery, useLiveEvent, useServices } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { AgentAvatar, EmptyState, ErrorState, LoadingRows, PageHeader } from "../components/common.tsx";
import { LiveView } from "../components/live-view.tsx";
import { Badge, type BadgeTone } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogContent } from "../components/ui/dialog.tsx";
import { Input, Label, NativeSelect } from "../components/ui/input.tsx";
import { toast } from "../components/toaster.tsx";
import { serviceLabel } from "../lib/labels.ts";

const STATUS_TONE: Record<Login["status"], BadgeTone> = { ok: "success", expired: "warning", "needs-2fa": "warning", "needs-login": "warning", error: "danger" };
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The fields of a login's secret, as the packages that read them expect (see Login in contracts). */
export function secretFields(login: Pick<Login, "kind" | "service">): { name: string; optional?: boolean; secret: boolean }[] {
  if (login.service === "telegram") return [{ name: "token", secret: true }];
  if (login.kind === "api-key") return [{ name: "apiKey", secret: true }];
  if (login.kind === "password") return [{ name: "username", secret: false }, { name: "password", secret: true }, { name: "totp", optional: true, secret: true }];
  return [];
}

/**
 * Saves the login and the agents' side of the grant together: an agent is allowed when the login lists it or it lists
 * the login (loginUsableBy), so unticking an agent also removes the login from that agent's access.logins.
 */
async function saveLoginWithGrants(api: ReturnType<typeof useServices>["api"], login: Login, agents: AgentDefinition[]): Promise<Login> {
  const saved = await callApi(api, "saveLogin", { params: { id: login.id }, body: login });
  for (const agent of agents) {
    const allowed = login.allowedAgentIds.includes(agent.id);
    const listed = agent.access.logins.includes(login.id);
    if (!allowed && listed) {
      await callApi(api, "saveAgent", { params: { id: agent.id }, body: { ...agent, access: { ...agent.access, logins: agent.access.logins.filter((x) => x !== login.id) } } });
    }
  }
  return saved;
}

function LoginDialog({ login, onClose }: { login?: Login; onClose: () => void }) {
  const { t } = useI18n();
  const { api } = useServices();
  const qc = useQueryClient();
  const agents = useApiQuery("listAgents");
  const all = agents.data?.map((x) => x.agent) ?? [];
  const [draft, setDraft] = useState<Login>(() => {
    if (!login) return { id: newId("lgn"), label: "", service: "", kind: "browser-session", sites: [], allowedAgentIds: [], concurrency: "parallel", status: "needs-login", createdAt: new Date().toISOString() };
    // Show both sides of the grant as ticked; saving writes them back as the login's list.
    return { ...login, allowedAgentIds: all.filter((a) => loginUsableBy(login, a)).map((a) => a.id) };
  });
  const [sites, setSites] = useState(draft.sites.join(", "));
  const [busy, setBusy] = useState(false);
  const concurrencyValue = typeof draft.concurrency === "string" ? draft.concurrency : "max";
  return (
    <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent title={login ? t("logins.edit", { label: login.label }) : t("logins.new")} closeLabel={t("common.close")}>
        <form
          className="space-y-4 p-5"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            try {
              const next: Login = { ...draft, label: draft.label.trim(), service: draft.service.trim(), sites: sites.split(/[\s,]+/).filter(Boolean) };
              await saveLoginWithGrants(api, next, all);
              await qc.invalidateQueries({ queryKey: ["logins"] });
              await qc.invalidateQueries({ queryKey: ["listAgents"] });
              toast({ title: t("logins.saved", { label: next.label }), tone: "success" });
              onClose();
            } catch (err) {
              toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" });
            } finally {
              setBusy(false);
            }
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="l-label">{t("logins.label")}</Label>
              <Input id="l-label" value={draft.label} onChange={(e) => setDraft({ ...draft, label: e.target.value })} required />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="l-service">{t("logins.service")}</Label>
              <Input id="l-service" value={draft.service} onChange={(e) => setDraft({ ...draft, service: e.target.value })} required placeholder="wordpress" />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="l-kind">{t("logins.kind")}</Label>
            <NativeSelect id="l-kind" value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as Login["kind"] })} disabled={!!login}>
              {(["browser-session", "api-key", "password", "oauth"] as const).map((k) => <option key={k} value={k}>{t(`loginKind.${k}`)}</option>)}
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="l-sites">{t("logins.sites")}</Label>
            <Input id="l-sites" value={sites} onChange={(e) => setSites(e.target.value)} placeholder="example.com, app.example.com" />
            {draft.kind === "browser-session" ? <p className="text-xs text-ink-3">{t("logins.sitesHelp")}</p> : null}
          </div>
          {draft.kind === "browser-session" ? (
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="l-check">{t("logins.checkUrl")}</Label>
                <Input id="l-check" value={draft.checkUrl ?? ""} onChange={(e) => setDraft({ ...draft, checkUrl: e.target.value || undefined })} placeholder="https://" />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="l-selector">{t("logins.loggedInSelector")}</Label>
                <Input id="l-selector" value={draft.loggedInSelector ?? ""} onChange={(e) => setDraft({ ...draft, loggedInSelector: e.target.value || undefined })} className="font-mono" />
              </div>
            </div>
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="l-conc">{t("logins.concurrency")}</Label>
              <NativeSelect
                id="l-conc"
                value={concurrencyValue}
                onChange={(e) => {
                  const v = e.target.value;
                  setDraft({ ...draft, concurrency: v === "max" ? { max: 2 } : (v as "parallel" | "exclusive") });
                }}
              >
                <option value="parallel">{t("concurrency.parallel")}</option>
                <option value="exclusive">{t("concurrency.exclusive")}</option>
                <option value="max">{t("logins.concurrencyMax")}</option>
              </NativeSelect>
            </div>
            {typeof draft.concurrency === "object" ? (
              <div className="space-y-1.5">
                <Label htmlFor="l-max">{t("logins.maxAtOnce")}</Label>
                <Input id="l-max" type="number" min={1} value={draft.concurrency.max} onChange={(e) => setDraft({ ...draft, concurrency: { max: Math.max(1, Number(e.target.value) || 1) } })} />
              </div>
            ) : null}
          </div>
          <fieldset className="space-y-1.5">
            <legend className="text-sm font-medium text-ink-2">{t("logins.agents")}</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {all.map((agent) => (
                <label key={agent.id} className="flex items-center gap-1.5 text-sm text-ink-2">
                  <input
                    type="checkbox"
                    checked={draft.allowedAgentIds.includes(agent.id)}
                    onChange={(e) =>
                      setDraft({ ...draft, allowedAgentIds: e.target.checked ? [...draft.allowedAgentIds, agent.id] : draft.allowedAgentIds.filter((x) => x !== agent.id) })
                    }
                  />
                  {agent.name}
                </label>
              ))}
            </div>
          </fieldset>
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={onClose}>{t("common.cancel")}</Button>
            <Button type="submit" variant="primary" disabled={busy || !draft.label.trim() || !draft.service.trim()}>{t("common.save")}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Write-only: the secret goes to the vault and is never shown again. */
function SecretDialog({ login, onClose }: { login: Login; onClose: () => void }) {
  const { t } = useI18n();
  const fields = secretFields(login);
  const [values, setValues] = useState<Record<string, string>>({});
  const save = useApiMutation("setLoginSecret", {
    invalidate: ["logins", "channels"],
    onSuccess: () => {
      toast({ title: t("logins.secretSaved"), tone: "success" });
      onClose();
    },
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
  const complete = fields.every((f) => f.optional || values[f.name]?.trim());
  return (
    <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent title={t("logins.secretTitle", { label: login.label })} description={t("logins.secretBody")} closeLabel={t("common.close")}>
        <form
          className="space-y-4 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            const secret = Object.fromEntries(Object.entries(values).filter(([, v]) => v.trim()).map(([k, v]) => [k, v.trim()]));
            save.mutate({ params: { id: login.id }, body: { secret } });
          }}
        >
          {fields.map((f) => (
            <div key={f.name} className="space-y-1.5">
              <Label htmlFor={`s-${f.name}`}>{t(`secretField.${f.name as "token"}`)}{f.optional ? ` (${t("common.optional")})` : ""}</Label>
              <Input id={`s-${f.name}`} type={f.secret ? "password" : "text"} autoComplete="off" value={values[f.name] ?? ""} onChange={(e) => setValues({ ...values, [f.name]: e.target.value })} />
            </div>
          ))}
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={onClose}>{t("common.cancel")}</Button>
            <Button type="submit" variant="primary" disabled={!complete || save.isPending}>{t("common.save")}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The login station: a visible browser window on the PC where the user logs in by hand. Here they see it live and
 * press "done" (the session is saved) or "cancel".
 */
function StationDialog({ login, viewUrl, onClose }: { login: Login; viewUrl: string; onClose: () => void }) {
  const { t } = useI18n();
  const [state, setState] = useState<"open" | "saved" | "cancelled" | "failed">("open");
  useLiveEvent(["login.station"], (e) => {
    if (e.data.loginId === login.id) setState(e.data.state);
  });
  const onError = (err: unknown) => toast({ title: t("logins.stationFailed"), body: errorText(err), tone: "danger" });
  const finish = useApiMutation("finishLoginStation", {
    invalidate: ["logins"],
    onSuccess: (r) => {
      toast({ title: r.saved ? t("logins.stationSaved", { label: login.label }) : t("logins.stationNotSaved"), body: t(`loginStatus.${r.status}`), tone: r.saved ? "success" : "warning" });
      onClose();
    },
    onError,
  });
  const cancel = useApiMutation("cancelLoginStation", { onSuccess: onClose, onError });
  return (
    <Dialog open onOpenChange={(v) => (!v && state === "open" ? cancel.mutate({ params: { id: login.id } }) : !v ? onClose() : undefined)}>
      <DialogContent title={t("logins.stationTitle", { label: login.label })} description={t("logins.stationBody")} closeLabel={t("common.close")} className="max-w-3xl">
        <div className="space-y-4 p-5">
          <LiveView viewUrl={viewUrl} label={t("logins.stationLive", { label: login.label })} />
          {state !== "open" ? <p role="status" className="text-sm text-ink-2">{t(`stationState.${state}`)}</p> : null}
          <div className="flex justify-end gap-2">
            <Button onClick={() => cancel.mutate({ params: { id: login.id } })} disabled={cancel.isPending || state !== "open"}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" onClick={() => finish.mutate({ params: { id: login.id } })} disabled={finish.isPending || state !== "open"}>
              {t("logins.stationDone")}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function LoginCard({ login, onStation, onEdit, onSecret }: { login: Login; onStation: (url: string) => void; onEdit: () => void; onSecret: () => void }) {
  const { t, fmt } = useI18n();
  const agents = useApiQuery("listAgents");
  const station = useApiMutation("loginStation", {
    onSuccess: (r) => onStation(r.viewUrl),
    onError: (err) => toast({ title: t("logins.stationFailed"), body: errorText(err), tone: "danger" }),
  });
  const allowed = agents.data?.filter((x) => loginUsableBy(login, x.agent)).map((x) => x.agent) ?? [];
  const concurrency = typeof login.concurrency === "string" ? t(`concurrency.${login.concurrency}`) : t("concurrency.max", { n: login.concurrency.max });
  return (
    <article className="flex flex-col rounded-xl border border-line bg-surface p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-base font-semibold text-ink">{login.label}</h3>
          <p className="text-xs text-ink-3">
            {[serviceLabel(login.service, login.label), t(`loginKind.${login.kind}`)].filter(Boolean).join(" · ")}
          </p>
        </div>
        <Badge tone={STATUS_TONE[login.status]}>{t(`loginStatus.${login.status}`)}</Badge>
      </div>
      <dl className="mt-3 space-y-1.5 text-sm">
        <div className="flex items-center justify-between gap-3">
          <dt className="text-ink-3">{t("logins.agents")}</dt>
          <dd className="flex -space-x-1.5 rtl:space-x-reverse">
            {allowed.length ? allowed.map((a) => <AgentAvatar key={a.id} agent={a} size="sm" className="ring-2 ring-surface" />) : <span className="text-ink-3">{t("logins.noAgents")}</span>}
          </dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-ink-3">{t("logins.concurrency")}</dt>
          <dd className="text-ink-2">{concurrency}</dd>
        </div>
        {login.sites.length ? (
          <div className="flex justify-between gap-3">
            <dt className="text-ink-3">{t("logins.sites")}</dt>
            <dd className="truncate text-ink-2">{login.sites.join(", ")}</dd>
          </div>
        ) : null}
        <div className="flex justify-between gap-3">
          <dt className="text-ink-3">{t("logins.checked")}</dt>
          <dd className="text-ink-2">{login.lastCheckedAt ? fmt.relative(login.lastCheckedAt) : t("logins.never")}</dd>
        </div>
      </dl>
      <div className="mt-4 flex-1" />
      <div className="flex flex-wrap gap-2">
        {login.kind === "browser-session" ? (
          <Button size="sm" variant={login.status === "ok" ? "secondary" : "primary"} onClick={() => station.mutate({ params: { id: login.id } })} disabled={station.isPending}>
            <KeyRound aria-hidden="true" />
            {login.status === "ok" ? t("logins.loginAgain") : t("logins.login")}
          </Button>
        ) : null}
        {secretFields(login).length ? (
          <Button size="sm" variant={login.status === "ok" ? "secondary" : "primary"} onClick={onSecret}>
            <LockKeyhole aria-hidden="true" />
            {t("logins.setSecret")}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" onClick={onEdit} aria-label={t("logins.edit", { label: login.label })}>
          <Pencil aria-hidden="true" />
        </Button>
      </div>
      {login.kind === "oauth" && login.status !== "ok" ? <p className="mt-2 text-xs text-ink-3">{t("logins.oauthNote")}</p> : null}
    </article>
  );
}

export function LoginsScreen() {
  const { t } = useI18n();
  const logins = useApiQuery("logins");
  const [station, setStation] = useState<{ login: Login; url: string } | null>(null);
  const [editing, setEditing] = useState<Login | "new" | null>(null);
  const [secret, setSecret] = useState<Login | null>(null);
  const needs = logins.data?.filter((l) => l.status !== "ok").length ?? 0;
  return (
    <Page>
      <PageHeader
        title={t("logins.title")}
        description={t("logins.description")}
        actions={
          <Button variant="primary" onClick={() => setEditing("new")}>
            <Plus aria-hidden="true" />
            {t("logins.new")}
          </Button>
        }
      />
      <p className="mb-6 flex items-center gap-2 text-sm text-ink-3">
        <LockKeyhole className="size-4" aria-hidden="true" />
        {t("logins.secretsNote")}
      </p>
      {needs ? <p className="mb-4 text-base text-warning-text">{t("logins.needsAttention", { count: needs })}</p> : null}
      {logins.isError ? <ErrorState error={logins.error} onRetry={() => void logins.refetch()} /> : null}
      {logins.isLoading ? <LoadingRows rows={3} /> : null}
      {logins.data && !logins.data.length ? <EmptyState icon={KeyRound} title={t("logins.empty")} /> : null}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {[...(logins.data ?? [])]
          .sort((a, b) => Number(a.status === "ok") - Number(b.status === "ok"))
          .map((l) => (
            <LoginCard key={l.id} login={l} onStation={(url) => setStation({ login: l, url })} onEdit={() => setEditing(l)} onSecret={() => setSecret(l)} />
          ))}
      </div>
      {station ? <StationDialog login={station.login} viewUrl={station.url} onClose={() => setStation(null)} /> : null}
      {editing ? <LoginDialog {...(editing === "new" ? {} : { login: editing })} onClose={() => setEditing(null)} /> : null}
      {secret ? <SecretDialog login={secret} onClose={() => setSecret(null)} /> : null}
    </Page>
  );
}
