import { Globe, ShieldAlert, Wifi } from "lucide-react";
import type { NetworkAddress, Settings } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { toast } from "../components/toaster.tsx";
import { Row } from "./settings.tsx";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** "http://192.168.1.20:4848" → "192.168.1.20:4848": what a person types in the app. */
export const displayHost = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");

/** Turns network access on or off (PUT /settings with the whole document; the engine applies it without a restart). */
export function useNetworkToggle() {
  const { t } = useI18n();
  const settings = useApiQuery("settings");
  const save = useApiMutation("saveSettings", {
    invalidate: ["settings", "network"],
    onSuccess: (s) => toast({ title: s.network.enabled ? t("network.turnedOn") : t("network.turnedOff"), tone: "success" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
  return {
    enabled: settings.data?.network.enabled ?? false,
    ready: !!settings.data,
    pending: save.isPending,
    set: (enabled: boolean) => {
      if (settings.data) save.mutate({ body: { ...settings.data, network: { enabled } } });
    },
  };
}

function AddressRow({ a }: { a: NetworkAddress }) {
  const { t } = useI18n();
  const Icon = a.kind === "tailscale" ? Globe : Wifi;
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-2.5">
      <Icon className="size-4 text-ink-3" aria-hidden="true" />
      <span className="text-sm text-ink">{t(`network.kind.${a.kind}`)}</span>
      <code className="font-mono text-[13px] text-ink-2">{displayHost(a.url)}</code>
      <span className="flex-1" />
      {a.listening ? <Badge tone="success">{t("network.listening")}</Badge> : <Badge tone="danger">{t("network.notListening", { error: a.error ?? "?" })}</Badge>}
    </li>
  );
}

/** Settings › Devices: network access for the phone app, with what Windows will ask and where TeamBot listens. */
export function NetworkAccessSection({ settings }: { settings: Settings }) {
  const { t } = useI18n();
  const toggle = useNetworkToggle();
  const enabled = settings.network.enabled;
  const network = useApiQuery("network", undefined, { enabled, refetchInterval: enabled ? 30_000 : false });
  const addresses = network.data?.addresses ?? [];
  return (
    <div className="max-w-2xl space-y-4">
      <Row label={t("network.toggle")} hint={t("network.toggleHint")} htmlFor="set-network">
        <Switch id="set-network" checked={enabled} disabled={toggle.pending || !toggle.ready} onCheckedChange={(v) => toggle.set(v)} />
      </Row>
      <div className="flex gap-3 rounded-lg bg-warning-soft px-4 py-3 text-[13px] text-warning-text" role="note">
        <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        <div className="space-y-1">
          <p className="font-medium">{t("network.firewallTitle")}</p>
          <p>{t("network.firewall")}</p>
        </div>
      </div>
      {enabled ? (
        addresses.length ? (
          <ul className="divide-y divide-line rounded-xl border border-line bg-surface" aria-label={t("network.addresses")}>
            {addresses.map((a) => (
              <AddressRow key={a.address} a={a} />
            ))}
          </ul>
        ) : network.data ? (
          <p className="text-[13px] text-ink-3">{t("network.noAddresses")}</p>
        ) : null
      ) : null}
    </div>
  );
}

/** On the pairing panel: a phone cannot reach this PC while network access is off, so say so and offer the switch. */
export function NetworkOffNote() {
  const { t } = useI18n();
  const toggle = useNetworkToggle();
  if (!toggle.ready || toggle.enabled) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg bg-warning-soft px-4 py-3 text-[13px] text-warning-text" role="status">
      <ShieldAlert className="size-4 shrink-0" aria-hidden="true" />
      <p className="min-w-0 flex-1">{t("network.offForPairing")}</p>
      <Button size="sm" variant="primary" onClick={() => toggle.set(true)} disabled={toggle.pending}>
        {t("network.turnOn")}
      </Button>
    </div>
  );
}
