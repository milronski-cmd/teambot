import { useState } from "react";
import { BellRing, CheckCircle2, Globe, KeyRound, ShieldAlert, Wifi, XCircle } from "lucide-react";
import type { NetworkAddress, PushTestResult, Settings } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input, Label } from "../components/ui/input.tsx";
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

/** The app's bundle id as built from the teambot-ios repo (APNs topic). */
const DEFAULT_BUNDLE_ID = "app.teambot.companion";
const APPLE_ID = /^[A-Z0-9]{10}$/;

/**
 * Settings › Devices: push to the iPhone app through Apple (APNs). Key ID, Team ID and bundle id go into the settings;
 * the .p8 key goes straight into the vault and is never shown again.
 */
export function PushSection({ settings }: { settings: Settings }) {
  const { t } = useI18n();
  const apns = settings.push.apns;
  const [keyId, setKeyId] = useState(apns.keyId ?? "");
  const [teamId, setTeamId] = useState(apns.teamId ?? "");
  const [bundleId, setBundleId] = useState(apns.bundleId ?? DEFAULT_BUNDLE_ID);
  const [results, setResults] = useState<PushTestResult["results"]>();
  const failed = (err: unknown) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" });
  const save = useApiMutation("saveSettings", { invalidate: ["settings"], onSuccess: () => toast({ title: t("push.saved"), tone: "success" }), onError: failed });
  const setKey = useApiMutation("setApnsKey", { invalidate: ["settings"], onSuccess: () => toast({ title: t("push.keySaved"), tone: "success" }), onError: failed });
  const test = useApiMutation("pushTest", { onSuccess: (r) => setResults(r.results), onError: failed });
  const ids = { keyId: keyId.trim().toUpperCase(), teamId: teamId.trim().toUpperCase(), bundleId: bundleId.trim() };
  const idsValid = APPLE_ID.test(ids.keyId) && APPLE_ID.test(ids.teamId) && ids.bundleId.includes(".");
  const ready = !!(apns.keyId && apns.teamId && apns.bundleId && apns.hasKey);
  return (
    <div className="max-w-2xl space-y-4">
      <p className="text-[13px] text-ink-2">{t("push.intro")}</p>
      <form
        className="grid gap-3 sm:grid-cols-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (idsValid) save.mutate({ body: { ...settings, push: { ...settings.push, apns: { ...apns, ...ids } } } });
        }}
      >
        <div className="space-y-1.5">
          <Label htmlFor="apns-key-id">{t("push.keyId")}</Label>
          <Input id="apns-key-id" value={keyId} onChange={(e) => setKeyId(e.target.value)} placeholder="ABC123DEFG" maxLength={10} autoComplete="off" className="font-mono" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="apns-team-id">{t("push.teamId")}</Label>
          <Input id="apns-team-id" value={teamId} onChange={(e) => setTeamId(e.target.value)} placeholder="TEAM123456" maxLength={10} autoComplete="off" className="font-mono" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="apns-bundle-id">{t("push.bundleId")}</Label>
          <Input id="apns-bundle-id" value={bundleId} onChange={(e) => setBundleId(e.target.value)} placeholder={DEFAULT_BUNDLE_ID} autoComplete="off" className="font-mono" />
        </div>
        <div className="flex items-center gap-3 sm:col-span-3">
          <Button type="submit" disabled={!idsValid || save.isPending}>{t("common.save")}</Button>
          {!idsValid && (keyId || teamId) ? <p className="text-xs text-ink-3">{t("push.idsHint")}</p> : null}
        </div>
      </form>
      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3">
        <KeyRound className="size-4 text-ink-3" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="text-sm text-ink">{t("push.key")}</p>
          <p className="text-xs text-ink-3">{t("push.keyHint")}</p>
        </div>
        {apns.hasKey ? <Badge tone="success">{t("push.keyStored")}</Badge> : <Badge tone="warning">{t("push.noKey")}</Badge>}
        <label className="inline-flex h-8 cursor-pointer items-center rounded-lg border border-line px-3 text-[13px] font-medium text-ink hover:border-line-strong focus-within:ring-2 focus-within:ring-accent/25">
          {apns.hasKey ? t("push.replaceKey") : t("push.chooseKey")}
          <input
            type="file"
            accept=".p8,.pem"
            className="sr-only"
            disabled={setKey.isPending}
            onChange={async (e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) setKey.mutate({ body: { key: await file.text() } });
            }}
          />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" disabled={!ready || test.isPending} onClick={() => test.mutate({})}>
          <BellRing aria-hidden="true" />
          {t("push.test")}
        </Button>
        {!ready ? <p className="text-xs text-ink-3">{t("push.notReady")}</p> : null}
      </div>
      {results ? (
        results.length ? (
          <ul className="divide-y divide-line rounded-xl border border-line bg-surface" aria-label={t("push.results")}>
            {results.map((r) => (
              <li key={r.deviceId} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-sm">
                {r.ok ? <CheckCircle2 className="size-4 text-success" aria-hidden="true" /> : <XCircle className="size-4 text-danger" aria-hidden="true" />}
                <span className="text-ink">{r.name}</span>
                <span className="text-xs text-ink-3">{r.ok ? t("push.sent") : t("push.notSent", { error: r.error ?? "?" })}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-[13px] text-ink-3">{t("push.noDevices")}</p>
        )
      ) : null}
    </div>
  );
}

