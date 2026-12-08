import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import QRCode from "qrcode";
import { CheckCircle2, Cpu, Laptop, Link2, Monitor, ShieldCheck, Smartphone, TriangleAlert } from "lucide-react";
import type { AuditEntry, Device, Settings } from "@teambot/contracts";
import { useApiMutation, useApiQuery } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { useTheme, type ThemePref } from "../lib/theme.tsx";
import { Page } from "../app/shell.tsx";
import { cn } from "../lib/cn.ts";
import { EmptyState, ErrorState, LoadingRows, PageHeader, Section } from "../components/common.tsx";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Input, Label, NativeSelect } from "../components/ui/input.tsx";
import { Progress } from "../components/ui/progress.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../components/ui/tabs.tsx";
import { toast } from "../components/toaster.tsx";

function Row({ label, hint, htmlFor, children }: { label: string; hint?: string; htmlFor?: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 py-4">
      <div className="min-w-0">
        <Label htmlFor={htmlFor} className="text-sm text-ink">{label}</Label>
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
        <div className="flex rounded-lg border border-line bg-surface p-0.5" role="radiogroup" aria-label={t("settings.theme")}>
          {(["system", "light", "dark"] as ThemePref[]).map((p) => (
            <button
              key={p}
              type="button"
              role="radio"
              aria-checked={pref === p}
              onClick={() => {
                setPref(p);
                persist({ theme: p });
              }}
              className={cn("h-8 rounded-md px-3 text-[13px] text-ink-3", pref === p && "bg-hover text-ink")}
            >
              {t(`theme.${p}`)}
            </button>
          ))}
        </div>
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

function ProvidersTab({ settings }: { settings: Settings }) {
  const { t, fmt } = useI18n();
  const providers = useApiQuery("providers");
  return (
    <div className="space-y-10">
      <Section title={t("settings.providers")} id="providers">
        {providers.isLoading ? <LoadingRows rows={3} /> : null}
        {providers.isError ? <ErrorState error={providers.error} onRetry={() => void providers.refetch()} /> : null}
        <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
          {providers.data?.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-4 px-4 py-3.5">
              <Cpu className="size-4 text-ink-3" aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-2 text-sm text-ink">
                  {p.label}
                  <Badge tone="outline">{t(`providerKind.${p.kind}`)}</Badge>
                  <Badge tone={p.available ? "success" : "warning"}>{p.available ? t("settings.available") : t("settings.unavailable")}</Badge>
                </p>
                {p.detail ? <p className="text-xs text-ink-3">{p.detail}</p> : null}
                {p.usageWindows.map((w) => (
                  <div key={w.name} className="mt-2 flex max-w-sm items-center gap-3">
                    <span className="w-14 shrink-0 text-xs text-ink-3">{w.name}</span>
                    <Progress value={w.usedFraction} label={`${p.label} ${w.name}`} tone={w.usedFraction > 0.85 ? "warning" : "accent"} />
                    <span className="tabular w-10 text-end text-xs text-ink-2">{fmt.percent(w.usedFraction)}</span>
                  </div>
                ))}
              </div>
              {p.kind === "api" ? <KeyForm id={p.id} /> : null}
            </li>
          ))}
        </ul>
        <p className="mt-2 text-xs text-ink-3">{t("settings.keysNote")}</p>
      </Section>
      <Section title={t("settings.routing")} id="routing">
        <div className="overflow-x-auto rounded-xl border border-line bg-surface">
          <table className="w-full text-[13px]">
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
                  <td className="px-4 py-2 font-mono text-xs text-ink-2">{r.primary}</td>
                  <td className="px-4 py-2 font-mono text-xs text-ink-3">{r.fallback.join(" → ") || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>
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

function Pairing() {
  const { t } = useI18n();
  const [now, setNow] = useState(() => Date.now());
  const code = useApiMutation("pairingCode", {
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  const data = code.data;
  const left = data ? Math.max(0, Math.round((Date.parse(data.expiresAt) - now) / 1000)) : 0;
  useEffect(() => {
    if (!data) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [data]);
  if (!data || left === 0) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" onClick={() => code.mutate({})} disabled={code.isPending}>
          <Smartphone aria-hidden="true" />
          {data ? t("devices.newCode") : t("devices.pair")}
        </Button>
        {data ? <span className="text-xs text-ink-3">{t("devices.expired")}</span> : null}
      </div>
    );
  }
  const grouped = data.code.replace(/(.{4})(?=.)/g, "$1 ");
  return (
    <div className="flex flex-wrap items-center gap-6 rounded-xl border border-line bg-surface p-5">
      <QrCode text={data.qrPayload} label={t("devices.qrLabel")} />
      <div className="space-y-2">
        <p className="text-sm text-ink-2">{t("devices.scan")}</p>
        <p className="font-mono text-2xl font-semibold tracking-[0.2em] text-ink" aria-label={t("devices.code")}>
          {grouped}
        </p>
        <p className="tabular text-xs text-ink-3" role="timer">
          {t("devices.expiresIn", { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` })}
        </p>
      </div>
    </div>
  );
}

const PLATFORM_ICON: Record<Device["platform"], typeof Smartphone> = { ios: Smartphone, android: Smartphone, web: Laptop, desktop: Monitor };

function DevicesTab() {
  const { t, fmt } = useI18n();
  const devices = useApiQuery("devices");
  const revoke = useApiMutation("revokeDevice", {
    invalidate: ["devices"],
    onSuccess: () => toast({ title: t("devices.revoked"), tone: "success" }),
    onError: (err) => toast({ title: t("common.actionFailed"), body: err instanceof Error ? err.message : "", tone: "danger" }),
  });
  return (
    <div className="space-y-10">
      <Section title={t("devices.pairTitle")} id="pair">
        <Pairing />
      </Section>
      <Section title={t("devices.title")} id="devices">
        {devices.isLoading ? <LoadingRows rows={2} /> : null}
        {devices.data && !devices.data.length ? <EmptyState title={t("devices.empty")} /> : null}
        <ul className="divide-y divide-line rounded-xl border border-line bg-surface">
          {devices.data?.map((d) => {
            const Icon = PLATFORM_ICON[d.platform];
            return (
              <li key={d.id} className={cn("flex items-center gap-3 px-4 py-3", d.revoked && "opacity-60")}>
                <Icon className="size-4 text-ink-3" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <p className="text-sm text-ink">{d.name}</p>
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
      <Section title={t("channels.title")} id="channels">
        <p className="flex items-start gap-2 rounded-xl border border-dashed border-line px-4 py-3 text-[13px] text-ink-3">
          <Link2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
          {t("channels.notYet")}
        </p>
      </Section>
    </div>
  );
}

/** Checks that each loaded entry's prevHash equals the hash before it (linkage only; the server verifies content hashes). */
export function auditLinked(entries: AuditEntry[]): { ok: true } | { ok: false; brokenAt: number } {
  const sorted = [...entries].sort((a, b) => a.seq - b.seq);
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.seq === sorted[i - 1]!.seq + 1 && sorted[i]!.prevHash !== sorted[i - 1]!.hash) return { ok: false, brokenAt: sorted[i]!.seq };
  }
  return { ok: true };
}

function SecurityTab() {
  const { t, fmt } = useI18n();
  const audit = useApiQuery("audit");
  const linked = audit.data ? auditLinked(audit.data) : undefined;
  return (
    <div className="space-y-6">
      <p className="max-w-2xl text-[13px] text-ink-3">{t("security.intro")}</p>
      {linked ? (
        <p className={cn("flex items-center gap-2 text-sm", linked.ok ? "text-success-text" : "text-danger-text")} role="status">
          {linked.ok ? <CheckCircle2 className="size-4" aria-hidden="true" /> : <TriangleAlert className="size-4" aria-hidden="true" />}
          {linked.ok ? t("security.chainOk") : t("security.chainBroken", { seq: linked.brokenAt })}
        </p>
      ) : null}
      {audit.isLoading ? <LoadingRows rows={4} /> : null}
      {audit.isError ? <ErrorState error={audit.error} onRetry={() => void audit.refetch()} /> : null}
      <div className="overflow-x-auto rounded-xl border border-line bg-surface">
        <table className="w-full text-[13px]">
          <thead>
            <tr className="border-b border-line text-ink-3">
              <th scope="col" className="px-4 py-2 text-start font-medium">#</th>
              <th scope="col" className="px-4 py-2 text-start font-medium">{t("security.when")}</th>
              <th scope="col" className="px-4 py-2 text-start font-medium">{t("security.actor")}</th>
              <th scope="col" className="px-4 py-2 text-start font-medium">{t("security.action")}</th>
              <th scope="col" className="px-4 py-2 text-start font-medium">{t("security.hash")}</th>
            </tr>
          </thead>
          <tbody>
            {[...(audit.data ?? [])].reverse().map((e) => (
              <tr key={e.seq} className="border-b border-line last:border-0">
                <td className="tabular px-4 py-2 text-ink-3">{e.seq}</td>
                <td className="px-4 py-2 text-ink-2">{fmt.dateTime(e.at)}</td>
                <td className="px-4 py-2 text-ink">{e.actor}</td>
                <td className="px-4 py-2 text-ink-2">
                  <span className="font-mono text-xs">{e.action}</span>
                  {e.subject ? <span className="text-ink-3"> · {e.subject}</span> : null}
                </td>
                <td className="px-4 py-2 font-mono text-[11px] text-ink-3" title={e.hash}>{e.hash.slice(0, 12)}…</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const TABS = ["general", "providers", "devices", "security"] as const;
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
          <TabsList>
            <TabsTrigger value="general">{t("settings.tabGeneral")}</TabsTrigger>
            <TabsTrigger value="providers">{t("settings.tabProviders")}</TabsTrigger>
            <TabsTrigger value="devices">{t("settings.tabDevices")}</TabsTrigger>
            <TabsTrigger value="security">
              <ShieldCheck aria-hidden="true" />
              {t("settings.tabSecurity")}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="general">
            <GeneralTab settings={settings.data} />
          </TabsContent>
          <TabsContent value="providers">
            <ProvidersTab settings={settings.data} />
          </TabsContent>
          <TabsContent value="devices">
            <DevicesTab />
          </TabsContent>
          <TabsContent value="security">
            <SecurityTab />
          </TabsContent>
        </Tabs>
      ) : null}
    </Page>
  );
}
