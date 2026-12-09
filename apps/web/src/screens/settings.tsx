import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import QRCode from "qrcode";
import { BellRing, Cpu, Laptop, Monitor, Plus, ShieldCheck, Smartphone, Trash2, X } from "lucide-react";
import type { DeviceView, LocalEmbeddingStatus, ProviderStatus, Settings } from "@teambot/contracts";
import { useApiMutation, useApiQuery, useLiveEvent } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { useTheme, type ThemePref } from "../lib/theme.tsx";
import { Page } from "../app/shell.tsx";
import { cn } from "../lib/cn.ts";
import { EmptyState, ErrorState, LoadingRows, PageHeader, Section } from "../components/common.tsx";
import { Badge, type BadgeTone } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Dialog, DialogContent } from "../components/ui/dialog.tsx";
import { Input, Label, NativeSelect } from "../components/ui/input.tsx";
import { Progress } from "../components/ui/progress.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { Segmented } from "../components/ui/segmented.tsx";
import { ModelName } from "../components/model-name.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs.tsx";
import { toast } from "../components/toaster.tsx";
import { ChannelsTab, McpTab } from "./settings-integrations.tsx";
import { LicensesButton } from "./settings-about.tsx";
import { QualityTab, SecurityTab } from "./settings-security.tsx";
import { NetworkAccessSection, NetworkOffNote, PushSection, displayHost } from "./settings-phone.tsx";

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Saves a changed copy of the whole Settings (PUT /settings takes the full document). */
export function useSaveSettings() {
  const { t } = useI18n();
  return useApiMutation("saveSettings", {
    invalidate: ["settings", "providers", "channels"],
    onSuccess: () => toast({ title: t("settings.saved"), tone: "success" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
}

export function Row({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 py-4">
      <div className="min-w-0">
        <Label htmlFor={htmlFor} className="text-base text-ink">{label}</Label>
        {hint ? <p className="text-xs text-ink-3">{hint}</p> : null}
      </div>
      {children}
    </div>
  );
}

function GeneralTab({ settings }: { settings: Settings }) {
  const { t, locale, setLocale } = useI18n();
  const { pref, setPref } = useTheme();
  const [phone, setPhone] = useState(settings.notifications.phone);
  const [quiet, setQuiet] = useState(settings.notifications.quietHours ?? "");
  const save = useApiMutation("saveSettings", {
    invalidate: ["settings"],
    onSuccess: () => toast({ title: t("settings.saved"), tone: "success" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const latest = useRef(settings);
  const saving = save.isPending;
  useEffect(() => {
    if (!saving) latest.current = settings;
  }, [settings, saving]);
  const persist = (patch: Partial<Settings>) => {
    const next = { ...latest.current, ...patch };
    latest.current = next;
    save.mutate({ body: next });
  };
  return (
    <div className="max-w-2xl divide-y divide-line">
      <Row label={t("settings.language")} htmlFor="set-lang">
        <NativeSelect
          id="set-lang"
          value={locale}
          onChange={(e) => {
            const l = e.target.value as Settings["locale"];
            setLocale(l);
            persist({ locale: l });
          }}
          className="w-40"
        >
          <option value="nl">Nederlands</option>
          <option value="en">English</option>
        </NativeSelect>
      </Row>
      <Row label={t("settings.theme")}>
        <Segmented
          mode="radio"
          label={t("settings.theme")}
          value={pref}
          onChange={(p) => {
            setPref(p);
            persist({ theme: p });
          }}
          options={(["system", "light", "dark"] as ThemePref[]).map((p) => ({ value: p, label: t(`theme.${p}`) }))}
        />
      </Row>
      <Row label={t("settings.phoneNotifications")} hint={t("settings.phoneNotificationsHint")} htmlFor="set-phone">
        <Switch
          id="set-phone"
          checked={phone}
          onCheckedChange={(v) => {
            setPhone(v);
            persist({ notifications: { ...latest.current.notifications, phone: v } });
          }}
        />
      </Row>
      <Row label={t("settings.quietHours")} hint={t("settings.quietHoursHint")} htmlFor="set-quiet">
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            const n = { ...latest.current.notifications, phone };
            if (quiet.trim()) n.quietHours = quiet.trim();
            else delete n.quietHours;
            persist({ notifications: n });
          }}
        >
          <Input id="set-quiet" value={quiet} onChange={(e) => setQuiet(e.target.value)} placeholder="22:00-07:30" className="w-36" pattern="^\d{2}:\d{2}-\d{2}:\d{2}$|^$" />
          <Button type="submit" size="md">{t("common.save")}</Button>
        </form>
      </Row>
      <Row label={t("settings.stopHotkey")} hint={t("settings.stopHotkeyHint")}>
        <kbd className="rounded-md border border-line bg-surface px-2 py-1 font-mono text-xs text-ink-2">{settings.pcAccessHotkey}</kbd>
      </Row>
      <DenyTools value={settings.security.denyTools} onChange={(denyTools) => persist({ security: { ...latest.current.security, denyTools } })} />
      <Row label={t("about.licenses")} hint={t("about.licensesHint")}>
        <LicensesButton />
      </Row>
    </div>
  );
}

/** The person's "never" list: tool patterns no agent may call, whatever its own access says. */
function DenyTools({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const { t } = useI18n();
  const [pattern, setPattern] = useState("");
  return (
    <div className="py-4">
      <Label htmlFor="set-deny" className="text-base text-ink">{t("settings.denyTools")}</Label>
      <p className="text-xs text-ink-3">{t("settings.denyToolsHint")}</p>
      {value.length ? (
        <ul className="mt-3 flex flex-wrap gap-2">
          {value.map((p) => (
            <li key={p} className="flex items-center gap-1 rounded-full border border-line bg-surface py-0.5 ps-2.5 pe-1 font-mono text-xs text-ink-2">
              {p}
              <button type="button" onClick={() => onChange(value.filter((x) => x !== p))} className="rounded-full p-0.5 text-ink-3 hover:bg-hover hover:text-ink" aria-label={t("settings.denyRemove", { pattern: p })}>
                <X className="size-3" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-xs text-ink-3">{t("settings.denyEmpty")}</p>
      )}
      <form
        className="mt-3 flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          const p = pattern.trim();
          if (p && !value.includes(p)) onChange([...value, p]);
          setPattern("");
        }}
      >
        <Input id="set-deny" value={pattern} onChange={(e) => setPattern(e.target.value)} placeholder="mcp:wordpress:delete_*" className="w-72 font-mono" />
        <Button type="submit" disabled={!pattern.trim()}>{t("settings.denyAdd")}</Button>
      </form>
    </div>
  );
}

function KeyForm({ id }: { id: string }) {
  const { t } = useI18n();
  const [key, setKey] = useState("");
  const save = useApiMutation("setProviderKey", {
    invalidate: ["providers", "settings"],
    onSuccess: () => {
      setKey("");
      toast({ title: t("settings.keySaved"), tone: "success" });
    },
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  return (
    <form
      className="flex gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (key.trim()) save.mutate({ params: { id }, body: { key: key.trim() } });
      }}
    >
      <Input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={t("settings.apiKey")} aria-label={t("settings.apiKeyFor", { id })} className="w-56" />
      <Button type="submit" disabled={!key.trim() || save.isPending}>{t("common.save")}</Button>
    </form>
  );
}

const STATE_TONE: Record<ProviderStatus["state"], BadgeTone> = {
  ok: "success", "no-key": "warning", disabled: "neutral", "auth-failed": "danger", unreachable: "danger", benched: "warning", "not-installed": "neutral", "logged-out": "warning",
};

const EMBEDDING_TONE: Record<LocalEmbeddingStatus["state"], BadgeTone> = { present: "success", missing: "neutral", downloading: "accent", failed: "danger" };

/**
 * Settings.embeddings: may the engine download the local search model (the one outside service besides the AI
 * providers)? Shows whether the model is on this PC and the download as a status, polled while it runs.
 */
function LocalSearchModel({ settings }: { settings: Settings }) {
  const { t, fmt } = useI18n();
  const [allow, setAllow] = useState(settings.embeddings.allowModelDownload);
  const [polling, setPolling] = useState(false);
  const status = useApiQuery("embeddingModel", undefined, { refetchInterval: polling ? 1000 : false });
  const save = useApiMutation("saveSettings", {
    invalidate: ["settings", "providers", "embeddingModel"],
    onSuccess: () => toast({ title: t("settings.saved"), tone: "success" }),
    onError: (err) => {
      setAllow(settings.embeddings.allowModelDownload);
      toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" });
    },
  });
  const download = useApiMutation("downloadEmbeddingModel", {
    invalidate: ["embeddingModel", "providers"],
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
  const s = status.data;
  const downloading = s?.state === "downloading";
  useEffect(() => setPolling(downloading), [downloading]);
  useEffect(() => setAllow(settings.embeddings.allowModelDownload), [settings.embeddings.allowModelDownload]);
  const name = (s?.model ?? "").replace(/^transformers:/, "").split("/").at(-1) ?? "";
  const vars = { model: name, size: s?.sizeMb ?? 0, source: s?.source ?? "huggingface.co" };
  return (
    <Section title={t("localModel.title")} id="local-model">
      <div className="rounded-xl border border-line bg-surface px-4">
        <Row label={t("localModel.allow")} hint={s?.sizeMb ? t("localModel.hint", vars) : t("localModel.hintNoSize", vars)} htmlFor="set-model-download">
          <Switch
            id="set-model-download"
            checked={allow}
            disabled={save.isPending}
            onCheckedChange={(v) => {
              setAllow(v);
              save.mutate({ body: { ...settings, embeddings: { ...settings.embeddings, allowModelDownload: v } } });
            }}
          />
        </Row>
        <div className="border-t border-line py-3" aria-live="polite">
          {status.isError ? <ErrorState error={status.error} onRetry={() => void status.refetch()} /> : null}
          {s ? (
            <div className="space-y-2">
              <p className="flex flex-wrap items-center gap-2 text-sm text-ink-2">
                <Badge tone={EMBEDDING_TONE[s.state]}>{t(`localModel.state.${s.state}`)}</Badge>
                {downloading && s.progress !== undefined ? <span className="tabular text-xs text-ink-3">{fmt.percent(s.progress)}</span> : null}
                <span className="font-mono text-xs text-ink-3">{s.model.replace(/^transformers:/, "")}</span>
              </p>
              {downloading ? <Progress value={s.progress ?? 0} label={t("localModel.progressLabel")} className="max-w-sm" /> : null}
              {s.state === "failed" && s.error ? <p className="text-xs text-danger-text">{t("localModel.failedReason", { error: s.error })}</p> : null}
              {s.state !== "present" && !downloading && !s.allowDownload ? <p className="text-xs text-ink-3">{t("localModel.keywords")}</p> : null}
              {!s.inUse ? <p className="text-xs text-ink-3">{t("localModel.notInUse", { model: settings.routing.embedding?.primary ?? "" })}</p> : null}
              {s.allowDownload && (s.state === "failed" || s.state === "missing") ? (
                <Button size="sm" onClick={() => download.mutate({})} disabled={download.isPending}>
                  {s.state === "failed" ? t("localModel.retry") : t("localModel.downloadNow")}
                </Button>
              ) : null}
            </div>
          ) : status.isLoading ? (
            <LoadingRows rows={1} />
          ) : null}
        </div>
      </div>
    </Section>
  );
}

/** A user-defined OpenAI-compatible endpoint (DeepSeek, Groq, a LAN llama.cpp box): Settings.providers[id]. */
function CustomProviderDialog({ settings, id, onClose }: { settings: Settings; id?: string; onClose: () => void }) {
  const { t } = useI18n();
  const cur = id ? settings.providers[id] : undefined;
  const [pid, setPid] = useState(id ?? "");
  const [label, setLabel] = useState(cur?.label ?? "");
  const [baseUrl, setBaseUrl] = useState(cur?.baseUrl ?? "");
  const [needsKey, setNeedsKey] = useState(cur?.needsKey ?? true);
  const save = useSaveSettings();
  const idOk = /^[a-z0-9][a-z0-9-]{0,47}$/.test(pid) && (!!id || !settings.providers[pid]);
  return (
    <Dialog open onOpenChange={(v) => (!v ? onClose() : undefined)}>
      <DialogContent title={id ? t("settings.customEdit", { label: cur?.label ?? id }) : t("settings.customNew")} description={t("settings.customHelp")} closeLabel={t("common.close")}>
        <form
          className="space-y-4 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            const providers = { ...settings.providers, [pid]: { enabled: cur?.enabled ?? true, label: label.trim() || pid, baseUrl: baseUrl.trim(), compatible: "openai" as const, needsKey, hasKey: cur?.hasKey ?? false } };
            save.mutate({ body: { ...settings, providers } }, { onSuccess: onClose });
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="cp-id">{t("settings.customId")}</Label>
              <Input id="cp-id" value={pid} onChange={(e) => setPid(e.target.value.toLowerCase())} disabled={!!id} required className="font-mono" placeholder="deepseek" />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="cp-label">{t("settings.customLabel")}</Label>
              <Input id="cp-label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="DeepSeek" />
            </div>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="cp-url">{t("settings.customUrl")}</Label>
            <Input id="cp-url" type="url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} required placeholder="https://api.deepseek.com/v1" />
          </div>
          <label className="flex items-center justify-between gap-2 text-sm text-ink-2">
            {t("settings.customNeedsKey")}
            <Switch checked={needsKey} onCheckedChange={setNeedsKey} aria-label={t("settings.customNeedsKey")} />
          </label>
          <p className="text-xs text-ink-3">{t("settings.customModels", { id: pid || "id" })}</p>
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={onClose}>{t("common.cancel")}</Button>
            <Button type="submit" variant="primary" disabled={!idOk || !baseUrl.trim() || save.isPending}>{t("common.save")}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ProvidersTab({ settings }: { settings: Settings }) {
  const { t, fmt } = useI18n();
  const providers = useApiQuery("providers");
  const save = useSaveSettings();
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const custom = (id: string) => settings.providers[id]?.compatible === "openai";
  const setEnabled = (id: string, enabled: boolean) => {
    const cur = settings.providers[id] ?? { enabled: true, hasKey: false };
    save.mutate({ body: { ...settings, providers: { ...settings.providers, [id]: { ...cur, enabled } } } });
  };
  const remove = (id: string) => {
    const { [id]: _gone, ...rest } = settings.providers;
    save.mutate({ body: { ...settings, providers: rest } });
  };
  return (
    <div className="space-y-10">
      <Section
        title={t("settings.providers")}
        id="providers"
        action={
          <Button size="sm" variant="ghost" onClick={() => setEditing("new")}>
            <Plus aria-hidden="true" />
            {t("settings.customNew")}
          </Button>
        }
      >
        {providers.isLoading ? <LoadingRows rows={3} /> : null}
        {providers.isError ? <ErrorState error={providers.error} onRetry={() => void providers.refetch()} /> : null}
        <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
          {providers.data?.map((p) => {
            const conf = settings.providers[p.id];
            const keyless = custom(p.id) && conf?.needsKey === false;
            return (
              <li key={p.id} className="flex flex-wrap items-center gap-4 px-4 py-3.5">
                <Cpu className="size-4 text-ink-3" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-2 text-base text-ink">
                    {p.label}
                    <Badge tone="outline">{custom(p.id) ? t("settings.customBadge") : t(`providerKind.${p.kind}`)}</Badge>
                    <Badge tone={STATE_TONE[p.state]}>{t(`providerState.${p.state}`)}</Badge>
                  </p>
                  {p.state === "benched" && p.benchedUntil ? <p className="text-xs text-ink-3">{t("settings.benchedUntil", { when: fmt.time(p.benchedUntil) })}</p> : null}
                  {p.detail ? <p className="text-xs text-ink-3">{p.detail}</p> : null}
                  {conf?.baseUrl ? <p className="font-mono text-2xs text-ink-3">{conf.baseUrl}</p> : null}
                  {p.usageWindows.map((w) => (
                    <div key={w.name} className="mt-2 flex max-w-sm items-center gap-3">
                      <span className="w-14 shrink-0 text-xs text-ink-3">{w.name}</span>
                      <Progress value={w.usedFraction} label={`${p.label} ${w.name}`} tone={w.usedFraction > 0.85 ? "warning" : "accent"} />
                      <span className="tabular w-10 text-end text-xs text-ink-2">{fmt.percent(w.usedFraction)}</span>
                    </div>
                  ))}
                </div>
                {p.kind === "api" && !keyless ? <KeyForm id={p.id} /> : null}
                {conf ? <Switch checked={conf.enabled} onCheckedChange={(v) => setEnabled(p.id, v)} aria-label={t("settings.providerEnabled", { label: p.label })} /> : null}
                {custom(p.id) ? (
                  <div className="flex gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setEditing(p.id)}>{t("settings.customEditShort")}</Button>
                    <Button size="sm" variant="ghost" onClick={() => remove(p.id)} aria-label={t("settings.customRemove", { label: p.label })}>
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </div>
                ) : null}
              </li>
            );
          })}
        </ul>
        <p className="mt-2 text-xs text-ink-3">{t("settings.keysNote")}</p>
      </Section>
      <LocalSearchModel settings={settings} />
      <Section title={t("settings.routing")} id="routing">
        <div className="overflow-x-auto rounded-xl border border-line bg-surface shadow-raised">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-line text-ink-3">
                <th scope="col" className="px-4 py-2 text-start font-medium">{t("settings.role")}</th>
                <th scope="col" className="px-4 py-2 text-start font-medium">{t("settings.primary")}</th>
                <th scope="col" className="px-4 py-2 text-start font-medium">{t("settings.fallbacks")}</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(settings.routing).map(([role, r]) => (
                <tr key={role} className="border-b border-line last:border-0">
                  <td className="px-4 py-2 text-ink">{t(`modelRole.${role as "plan"}`)}</td>
                  <td className="px-4 py-2 text-ink-2"><ModelName refId={r.primary} /></td>
                  <td className="px-4 py-2 text-ink-3">
                    {r.fallback.length ? (
                      <span className="flex flex-wrap items-center gap-x-1.5">
                        {r.fallback.map((f, i) => (
                          <span key={f} className="inline-flex items-center gap-x-1.5">
                            {i ? <span aria-hidden="true">→</span> : null}
                            <ModelName refId={f} />
                          </span>
                        ))}
                      </span>
                    ) : "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
      {editing ? <CustomProviderDialog settings={settings} {...(editing === "new" ? {} : { id: editing })} onClose={() => setEditing(null)} /> : null}
    </div>
  );
}

/** QR as SVG from the qrcode module matrix: no canvas, follows the theme. */
export function QrCode({ text, label, size = 200 }: { text: string; label: string; size?: number }) {
  const path = useMemo(() => {
    const qr = QRCode.create(text, { errorCorrectionLevel: "M" });
    const n = qr.modules.size;
    let d = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.modules.get(r, c)) d += `M${c + 2} ${r + 2}h1v1h-1z`;
    return { d, n: n + 4 };
  }, [text]);
  return (
    <svg viewBox={`0 0 ${path.n} ${path.n}`} width={size} height={size} role="img" aria-label={label} className="rounded-lg bg-white p-1" shapeRendering="crispEdges">
      <path d={path.d} fill="#111" />
    </svg>
  );
}

/**
 * A pairing code with QR for a phone (purpose device) or a chat sender (channel-sender). The panel closes itself when
 * the server reports the pairing (pairing.changed) or the code expires.
 */
export function Pairing({ purpose = "device" }: { purpose?: "device" | "channel-sender" }) {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  const code = useApiMutation("pairingCode", {
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
  const data = code.data;
  const left = data ? Math.max(0, Math.round((Date.parse(data.expiresAt) - now) / 1000)) : 0;
  useEffect(() => {
    if (!data) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [data]);
  useLiveEvent(["pairing.changed"], (e) => {
    if (!data || e.data.purpose !== purpose || e.data.state !== "paired") return;
    code.reset();
    toast({ title: t("devices.pairedNow", { name: e.data.label ?? e.data.id }), tone: "success" });
  });
  if (!data || left === 0) {
    return (
      <div className="space-y-3">
        {purpose === "device" ? <NetworkOffNote /> : null}
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="primary" onClick={() => code.mutate({ body: { purpose } })} disabled={code.isPending}>
            <Smartphone aria-hidden="true" />
            {data ? t("devices.newCode") : purpose === "device" ? t("devices.pair") : t("channels.pairSender")}
          </Button>
          {data ? <span className="text-xs text-ink-3">{t("devices.expired")}</span> : null}
        </div>
      </div>
    );
  }
  const grouped = data.code.replace(/(.{4})(?=.)/g, "$1 ");
  return (
    <div className="flex flex-wrap items-center gap-6 rounded-xl border border-line bg-surface p-5">
      {purpose === "device" ? <QrCode text={data.qrPayload} label={t("devices.qrLabel")} /> : null}
      <div className="space-y-2">
        <p className="text-base text-ink-2">{purpose === "device" ? t("devices.scan") : t("channels.sendCode")}</p>
        <p className="font-mono text-2xl font-semibold tracking-[0.2em] text-ink" aria-label={t("devices.code")}>
          {grouped}
        </p>
        <p className="tabular text-xs text-ink-3" role="timer">
          {t("devices.expiresIn", { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` })}
        </p>
        {purpose === "device" && data.hosts?.length ? (
          <p className="text-xs text-ink-3">
            {t("devices.addresses")} <span className="font-mono text-ink-2">{data.hosts.map(displayHost).join(" · ")}</span>
          </p>
        ) : null}
        <Button size="sm" variant="ghost" onClick={() => code.reset()}>{t("common.cancel")}</Button>
      </div>
      {purpose === "device" ? <div className="basis-full"><NetworkOffNote /></div> : null}
    </div>
  );
}

const PLATFORM_ICON: Record<DeviceView["platform"], typeof Smartphone> = { ios: Smartphone, android: Smartphone, web: Laptop, desktop: Monitor };

function DevicesTab({ settings }: { settings: Settings }) {
  const { t, fmt } = useI18n();
  const devices = useApiQuery("devices");
  const revoke = useApiMutation("revokeDevice", {
    invalidate: ["devices"],
    onSuccess: () => toast({ title: t("devices.revoked"), tone: "success" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: errorText(err), tone: "danger" }),
  });
  return (
    <div className="space-y-10">
      <Section title={t("network.title")} id="network">
        <NetworkAccessSection settings={settings} />
      </Section>
      <Section title={t("devices.pairTitle")} id="pair">
        <Pairing />
      </Section>
      <Section title={t("devices.title")} id="devices">
        {devices.isLoading ? <LoadingRows rows={2} /> : null}
        {devices.isError ? <ErrorState error={devices.error} onRetry={() => void devices.refetch()} /> : null}
        {devices.data && !devices.data.length ? <EmptyState title={t("devices.empty")} /> : null}
        <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
          {devices.data?.map((d) => {
            const Icon = PLATFORM_ICON[d.platform];
            return (
              <li key={d.id} className={cn("flex items-center gap-3 px-4 py-3", d.revoked && "opacity-60")}>
                <Icon className="size-4 text-ink-3" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="flex items-center gap-2 text-base text-ink">
                    {d.name}
                    {d.hasPush && !d.revoked ? (
                      <Badge tone="neutral">
                        <BellRing aria-hidden="true" />
                        {t("devices.push")}
                      </Badge>
                    ) : null}
                  </p>
                  <p className="text-xs text-ink-3">
                    {t("devices.paired", { when: fmt.date(d.pairedAt) })}
                    {d.lastSeenAt ? ` · ${t("devices.lastSeen", { when: fmt.relative(d.lastSeenAt) })}` : ""}
                  </p>
                </div>
                {d.revoked ? (
                  <Badge tone="neutral">{t("devices.revokedBadge")}</Badge>
                ) : (
                  <Button size="sm" variant="danger" onClick={() => revoke.mutate({ params: { id: d.id } })}>
                    {t("devices.revoke")}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      </Section>
      <Section title={t("push.title")} id="push">
        <PushSection settings={settings} />
      </Section>
    </div>
  );
}

const TABS = ["general", "providers", "devices", "channels", "mcp", "security", "quality"] as const;
type Tab = (typeof TABS)[number];

export function SettingsScreen() {
  const { t } = useI18n();
  const search = useSearch({ from: "/settings" });
  const navigate = useNavigate({ from: "/settings" });
  const settings = useApiQuery("settings");
  const tab: Tab = (TABS as readonly string[]).includes(search.tab ?? "") ? (search.tab as Tab) : "general";
  return (
    <Page>
      <PageHeader title={t("settings.title")} description={t("settings.description")} />
      {settings.isError ? <ErrorState error={settings.error} onRetry={() => void settings.refetch()} /> : null}
      {settings.isLoading ? <LoadingRows rows={4} /> : null}
      {settings.data ? (
        <Tabs value={tab} onValueChange={(v) => void navigate({ search: { tab: v } })}>
          <TabsList className="flex-wrap">
            <TabsTrigger value="general">{t("settings.tabGeneral")}</TabsTrigger>
            <TabsTrigger value="providers">{t("settings.tabProviders")}</TabsTrigger>
            <TabsTrigger value="devices">{t("settings.tabDevices")}</TabsTrigger>
            <TabsTrigger value="channels">{t("settings.tabChannels")}</TabsTrigger>
            <TabsTrigger value="mcp">{t("settings.tabMcp")}</TabsTrigger>
            <TabsTrigger value="security">
              <ShieldCheck aria-hidden="true" />
              {t("settings.tabSecurity")}
            </TabsTrigger>
            <TabsTrigger value="quality">{t("settings.tabQuality")}</TabsTrigger>
          </TabsList>
          <TabsContent value="general">
            <GeneralTab settings={settings.data} />
          </TabsContent>
          <TabsContent value="providers">
            <ProvidersTab settings={settings.data} />
          </TabsContent>
          <TabsContent value="devices">
            <DevicesTab settings={settings.data} />
          </TabsContent>
          <TabsContent value="channels">
            <ChannelsTab settings={settings.data} />
          </TabsContent>
          <TabsContent value="mcp">
            <McpTab />
          </TabsContent>
          <TabsContent value="security">
            <SecurityTab />
          </TabsContent>
          <TabsContent value="quality">
            <QualityTab />
          </TabsContent>
        </Tabs>
      ) : null}
    </Page>
  );
}
