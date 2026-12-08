import { useState } from "react";
import { ExternalLink, KeyRound, LockKeyhole } from "lucide-react";
import type { Login } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { AgentAvatar, EmptyState, ErrorState, LoadingRows, PageHeader } from "../components/common.tsx";
import { Badge, type BadgeTone } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogContent } from "../components/ui/dialog.tsx";
import { toast } from "../components/toaster.tsx";

const STATUS_TONE: Record<Login["status"], BadgeTone> = { ok: "success", expired: "warning", "needs-2fa": "warning", "needs-login": "warning", error: "danger" };

function LoginCard({ login, onStation }: { login: Login; onStation: (url: string, label: string) => void }) {
  const { t, fmt } = useI18n();
  const agents = useApiQuery("listAgents");
  const station = useApiMutation("loginStation", {
    onSuccess: (r) => onStation(r.viewUrl, login.label),
    onError: (err) => toast({ title: t("logins.stationFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const allowed = agents.data?.filter((x) => login.allowedAgentIds.includes(x.agent.id)).map((x) => x.agent) ?? [];
  const concurrency = typeof login.concurrency === "string" ? t(`concurrency.${login.concurrency}`) : t("concurrency.max", { n: login.concurrency.max });
  return (
    <article className="flex flex-col rounded-xl border border-line bg-surface p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="truncate text-sm font-semibold text-ink">{login.label}</h3>
          <p className="text-xs text-ink-3">
            {login.service} · {t(`loginKind.${login.kind}`)}
          </p>
        </div>
        <Badge tone={STATUS_TONE[login.status]}>{t(`loginStatus.${login.status}`)}</Badge>
      </div>
      <dl className="mt-3 space-y-1.5 text-[13px]">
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
      <Button
        size="sm"
        variant={login.status === "ok" ? "secondary" : "primary"}
        onClick={() => station.mutate({ params: { id: login.id } })}
        disabled={station.isPending}
        className="self-start"
      >
        <KeyRound aria-hidden="true" />
        {login.status === "ok" ? t("logins.loginAgain") : t("logins.login")}
      </Button>
    </article>
  );
}

export function LoginsScreen() {
  const { t } = useI18n();
  const logins = useApiQuery("logins");
  const [station, setStation] = useState<{ url: string; label: string } | null>(null);
  const needs = logins.data?.filter((l) => l.status !== "ok").length ?? 0;
  return (
    <Page>
      <PageHeader title={t("logins.title")} description={t("logins.description")} />
      <p className="mb-6 flex items-center gap-2 text-[13px] text-ink-3">
        <LockKeyhole className="size-4" aria-hidden="true" />
        {t("logins.secretsNote")}
      </p>
      {needs ? <p className="mb-4 text-sm text-warning-text">{t("logins.needsAttention", { count: needs })}</p> : null}
      {logins.isError ? <ErrorState error={logins.error} onRetry={() => void logins.refetch()} /> : null}
      {logins.isLoading ? <LoadingRows rows={3} /> : null}
      {logins.data && !logins.data.length ? <EmptyState icon={KeyRound} title={t("logins.empty")} /> : null}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {[...(logins.data ?? [])]
          .sort((a, b) => Number(a.status === "ok") - Number(b.status === "ok"))
          .map((l) => (
            <LoginCard key={l.id} login={l} onStation={(url, label) => setStation({ url, label })} />
          ))}
      </div>
      {station ? (
        <Dialog open onOpenChange={(v) => (!v ? setStation(null) : undefined)}>
          <DialogContent title={t("logins.stationTitle", { label: station.label })} description={t("logins.stationBody")} closeLabel={t("common.close")}>
            <div className="space-y-4 p-5">
              <a
                href={station.url}
                target="_blank"
                rel="noreferrer noopener"
                className="inline-flex h-9 items-center gap-2 rounded-lg bg-accent px-3.5 text-sm font-medium text-accent-ink hover:bg-accent-hover"
              >
                {t("logins.openStation")}
                <ExternalLink className="size-4" aria-hidden="true" />
              </a>
              <p className="break-all font-mono text-xs text-ink-3">{station.url}</p>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </Page>
  );
}
