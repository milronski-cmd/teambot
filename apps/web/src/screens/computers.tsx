import { useState } from "react";
import { Hand, Monitor, OctagonX, Play } from "lucide-react";
import { LiveRoutes, type ComputerSession, type HostControl } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { AgentAvatar, EmptyState, ErrorState, LoadingRows, PageHeader, Section, agentName } from "../components/common.tsx";
import { LiveView } from "../components/live-view.tsx";
import { Badge, type BadgeTone } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { toast } from "../components/toaster.tsx";

const STATE_TONE: Record<ComputerSession["state"], BadgeTone> = { starting: "warning", ready: "success", busy: "accent", sleeping: "neutral", stopped: "neutral", error: "danger" };
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The user's own PC: who has mouse and keyboard, who waits, and the buttons "go ahead now" and "stop". */
export function HostPanel({ host }: { host: HostControl }) {
  const { t, fmt } = useI18n();
  const agents = useApiQuery("listAgents");
  const onError = (err: unknown) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" });
  const allow = useApiMutation("hostAllow", { invalidate: ["host"], onError });
  const stop = useApiMutation("hostStop", { invalidate: ["host"], onError });
  const stopped = host.stoppedUntil && Date.parse(host.stoppedUntil) > Date.now();
  return (
    <section className="rounded-xl border border-line bg-surface p-5" aria-labelledby="host-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="host-title" className="flex items-center gap-2 text-[15px] font-semibold text-ink">
            <Monitor className="size-4 text-ink-3" aria-hidden="true" />
            {t("computers.hostTitle")}
          </h2>
          <p className="mt-1 text-[13px] text-ink-2">
            {stopped
              ? t("computers.hostStopped", { until: fmt.time(host.stoppedUntil!) })
              : host.state === "free"
                ? t("computers.hostFree")
                : host.state === "waiting-for-idle"
                  ? t("computers.hostWaiting", { agent: agentName(agents.data, host.agentId) })
                  : t("computers.hostInUse", { agent: agentName(agents.data, host.agentId), since: host.since ? fmt.relative(host.since) : "" })}
          </p>
          {host.queue.length ? <p className="mt-1 text-xs text-ink-3">{t("computers.hostQueue", { agents: host.queue.map((id) => agentName(agents.data, id)).join(", ") })}</p> : null}
        </div>
        <div className="flex gap-2">
          {stopped || host.state === "waiting-for-idle" ? (
            <Button size="sm" onClick={() => allow.mutate({ body: { ms: 10 * 60_000 } })} disabled={allow.isPending}>
              {stopped ? <Play aria-hidden="true" /> : <Hand aria-hidden="true" />}
              {stopped ? t("computers.hostLift") : t("computers.hostAllow")}
            </Button>
          ) : null}
          {host.state !== "free" && !stopped ? (
            <Button size="sm" variant="danger" onClick={() => stop.mutate({})} disabled={stop.isPending}>
              <OctagonX aria-hidden="true" />
              {t("computers.hostStop")}
            </Button>
          ) : null}
        </div>
      </div>
      {host.state === "waiting-for-idle" ? <p className="mt-3 text-xs text-ink-3">{t("computers.hostWaitingHelp")}</p> : null}
    </section>
  );
}

function ComputerCard({ session }: { session: ComputerSession }) {
  const { t, fmt } = useI18n();
  const agents = useApiQuery("listAgents");
  const agent = agents.data?.find((x) => x.agent.id === session.agentId)?.agent;
  const [watching, setWatching] = useState(false);
  const viewUrl = session.viewUrl ?? LiveRoutes.computerLive.path.replace(":agentId", encodeURIComponent(session.agentId));
  const live = session.state === "busy" || session.state === "ready";
  return (
    <li className="rounded-xl border border-line bg-surface p-4">
      <div className="flex items-center gap-3">
        {agent ? <AgentAvatar agent={agent} /> : null}
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-ink">{agent?.name ?? session.agentId}</p>
          <p className="text-xs text-ink-3">
            {t(`computerKind.${session.kind}`)} · {t("computers.since", { when: fmt.relative(session.startedAt) })}
          </p>
        </div>
        <Badge tone={STATE_TONE[session.state]}>{t(`computerState.${session.state}`)}</Badge>
      </div>
      {live ? (
        <div className="mt-3">
          {watching ? (
            <LiveView viewUrl={viewUrl} label={t("computers.liveOf", { agent: agent?.name ?? session.agentId })} />
          ) : (
            <Button size="sm" onClick={() => setWatching(true)}>
              {t("computers.watch")}
            </Button>
          )}
        </div>
      ) : null}
    </li>
  );
}

export function ComputersScreen() {
  const { t } = useI18n();
  const computers = useApiQuery("computers");
  const host = useApiQuery("host");
  return (
    <Page>
      <PageHeader title={t("computers.title")} description={t("computers.description")} />
      <div className="space-y-8">
        {host.isError ? <ErrorState error={host.error} onRetry={() => void host.refetch()} /> : null}
        {host.data ? <HostPanel host={host.data} /> : host.isLoading ? <LoadingRows rows={2} /> : null}
        <Section title={t("computers.agentComputers")} id="agent-computers">
          {computers.isLoading ? <LoadingRows rows={3} /> : null}
          {computers.isError ? <ErrorState error={computers.error} onRetry={() => void computers.refetch()} /> : null}
          {computers.data && !computers.data.length ? <EmptyState icon={Monitor} title={t("computers.empty")} body={t("computers.emptyBody")} /> : null}
          <ul className="grid gap-4 md:grid-cols-2">
            {computers.data?.map((c) => <ComputerCard key={c.id} session={c} />)}
          </ul>
        </Section>
      </div>
    </Page>
  );
}
