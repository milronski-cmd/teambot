import { useCallback, useEffect, useState } from 'react';
import { AlertCircle, ArrowDownRight, ArrowUpRight, ExternalLink, RefreshCw } from 'lucide-react';
import { api, on } from '../../lib/api';
import { cx } from '../../components/ui';
import { t } from '../../lib/i18n';
import { fmt, useTicker } from './charts';

/**
 * Google Ads per account and per campaign (28 nov 2026, the owner: "met de ads … moet het helemaal goed en in orde
 * gemaakt worden"): what it cost today and in the period, what it brought in (clicks, conversions, their value), per
 * campaign with its status and daily budget. Changing a campaign goes through the ADS bot (with approval); this page
 * only reads. Server: server/modules/mcp/business.ts (/dashboard/ads).
 */

interface Campaign {
  id: string;
  name: string;
  status: string;
  type: string;
  budget: number | null;
  cost: number;
  costBefore: number;
  clicks: number;
  impressions: number;
  conversions: number;
  value: number;
  today: number;
  yesterday: number;
  todayClicks: number;
  todayConversions: number;
}
interface Account {
  id: string;
  name: string;
  currency: string;
  cost: number;
  costBefore: number;
  clicks: number;
  clicksBefore: number;
  impressions: number;
  conversions: number;
  conversionsBefore: number;
  value: number;
  valueBefore: number;
  today: number;
  yesterday: number;
  todayClicks: number;
  todayConversions: number;
  campaigns: Campaign[];
}
interface AdsDetail {
  state: 'ok' | 'off' | 'error';
  note?: string;
  days: number;
  from: string;
  to: string;
  at: string;
  accounts: Account[];
}

const COLOR = 'var(--viz-2)';
const dagen = (n: number) => t('{0, plural, one {# dag} other {# dagen}}', n);
const STATUS: Record<string, string> = { ENABLED: 'Actief', PAUSED: 'Gepauzeerd', REMOVED: 'Verwijderd' };
const TYPE: Record<string, string> = { SEARCH: 'Zoeken', PERFORMANCE_MAX: 'Performance Max', SHOPPING: 'Shopping', DISPLAY: 'Display', VIDEO: 'Video', DEMAND_GEN: 'Demand Gen', DISCOVERY: 'Discovery', LOCAL: 'Lokaal', SMART: 'Slim', MULTI_CHANNEL: 'App' };
const money = (v: number, cur = 'EUR') => (cur === 'EUR' ? fmt(v, 'eur') : new Intl.NumberFormat(undefined, { style: 'currency', currency: cur }).format(v));
const ago = (at: string) => {
  const m = Math.round((Date.now() - new Date(at).getTime()) / 60_000);
  return m < 1 ? t('zojuist') : m < 60 ? t('{0, plural, one {# minuut} other {# minuten}} geleden', m) : new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
};

function Delta({ now, before }: { now: number; before: number }) {
  if (!before) return null;
  const c = ((now - before) / Math.abs(before)) * 100;
  // Less than half a percent either way reads as no change (never "−0%").
  if (Math.round(Math.abs(c)) === 0) return <span className="whitespace-nowrap text-[12px] font-semibold tabular-nums text-muted">0%</span>;
  const up = c >= 0;
  const Icon = up ? ArrowUpRight : ArrowDownRight;
  return (
    <span className="inline-flex items-center gap-0.5 whitespace-nowrap text-[12px] text-muted" title={t('Tegenover de periode ervoor')}>
      <Icon className="size-3" aria-hidden />
      <span className="font-semibold tabular-nums text-fg">
        {up ? '+' : '−'}
        {Math.abs(c) >= 1000 ? '999+' : Math.round(Math.abs(c))}%
      </span>
    </span>
  );
}

function Num({ label, value, sub }: { label: string; value: string; sub?: React.ReactNode }) {
  return (
    <div className="min-w-0 rounded-xl bg-fg/[0.04] px-3.5 py-2.5">
      <div className="truncate text-[12.5px] font-medium text-muted">{label}</div>
      <div className="mt-0.5 truncate text-[22px] font-semibold leading-tight tracking-tight tabular-nums">{value}</div>
      <div className="min-h-[18px] text-[12px] text-muted">{sub}</div>
    </div>
  );
}

function StatusDot({ status }: { status: string }) {
  // Status in words, the dot only supports it.
  const tone = status === 'ENABLED' ? 'bg-ok' : status === 'PAUSED' ? 'bg-muted' : 'bg-line-strong';
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap text-[12px] text-muted">
      <span className={cx('size-2 rounded-full', tone)} aria-hidden />
      {t(STATUS[status] || status)}
    </span>
  );
}

function AccountCard({ a, days }: { a: Account; days: number }) {
  const [all, setAll] = useState(false);
  const shown = all ? a.campaigns : a.campaigns.filter((c) => c.status === 'ENABLED' || c.cost > 0);
  const hidden = a.campaigns.length - shown.length;
  const perConv = a.conversions ? a.cost / a.conversions : null;
  const roas = a.cost ? a.value / a.cost : null;
  return (
    <section className="tb-glass min-w-0 rounded-2xl p-4" data-testid="ads-account">
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="flex min-w-0 items-center gap-2 text-[15px] font-semibold" translate="no">
          <span className="size-2.5 shrink-0 rounded-full" style={{ background: COLOR }} aria-hidden />
          {a.name}
        </h3>
        <span className="font-mono text-[11.5px] text-muted">{a.id.replace(/^(\d{3})(\d{3})(\d{4})$/, '$1-$2-$3')}</span>
        <a href={`https://ads.google.com/aw/overview?__c=${a.id}`} target="_blank" rel="noreferrer" className="ms-auto inline-flex items-center gap-1.5 text-[13px] font-medium text-muted hover:text-fg">
          {t('In Google Ads')} <ExternalLink className="size-3.5" aria-hidden />
        </a>
      </div>
      <div className="grid grid-cols-2 gap-2 md:grid-cols-3 xl:grid-cols-6">
        <Num label={t('Vandaag')} value={money(a.today, a.currency)} sub={t('gisteren {0}', money(a.yesterday, a.currency))} />
        <Num label={t('Kosten, {0}', dagen(days))} value={money(a.cost, a.currency)} sub={<Delta now={a.cost} before={a.costBefore} />} />
        <Num label={t('Klikken')} value={fmt(a.clicks, 'count')} sub={a.clicks ? t('{0} per klik', money(a.cost / a.clicks, a.currency)) : undefined} />
        <Num label={t('Conversies')} value={fmt(a.conversions, 'count')} sub={<Delta now={a.conversions} before={a.conversionsBefore} />} />
        <Num label={t('Kosten per conversie')} value={perConv === null ? '–' : money(perConv, a.currency)} />
        <Num label={t('Opbrengst (waarde)')} value={money(a.value, a.currency)} sub={roas === null ? undefined : t('{0}× de kosten', (Math.round(roas * 100) / 100).toLocaleString())} />
      </div>
      {/* Only campaigns that run or cost money; with none of those, no empty table (just the button below). */}
      {shown.length > 0 && (
        <div className="scroll-thin mt-4 overflow-x-auto rounded-xl border border-line">
          <table className="w-full min-w-[860px] text-start text-[13px]">
            <thead className="bg-surface-2 text-xs text-muted [&_th]:whitespace-nowrap">
              <tr>
                <th scope="col" className="px-3 py-2 text-start font-semibold">{t('Campagne')}</th>
                <th scope="col" className="px-3 py-2 text-start font-semibold">{t('Status')}</th>
                <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Budget per dag')}</th>
                <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Vandaag')}</th>
                <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Kosten, {0}', dagen(days))}</th>
                <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Klikken')}</th>
                <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Per klik')}</th>
                <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Conversies')}</th>
                <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Per conversie')}</th>
                <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Waarde')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {shown.map((c) => (
                <tr key={c.id} data-testid="ads-campaign">
                  <td className="max-w-[20rem] px-3 py-2">
                    <div className="truncate font-medium" translate="no" title={c.name}>
                      {c.name}
                    </div>
                    <div className="text-[11.5px] text-muted">{t(TYPE[c.type] || c.type || '')}</div>
                  </td>
                  <td className="px-3 py-2">
                    <StatusDot status={c.status} />
                  </td>
                  <td className="px-3 py-2 text-end tabular-nums text-muted">{c.budget === null ? '–' : money(c.budget, a.currency)}</td>
                  <td className="px-3 py-2 text-end tabular-nums">{money(c.today, a.currency)}</td>
                  <td className="px-3 py-2 text-end tabular-nums">
                    <span className="font-semibold">{money(c.cost, a.currency)}</span> <Delta now={c.cost} before={c.costBefore} />
                  </td>
                  <td className="px-3 py-2 text-end tabular-nums text-muted">{fmt(c.clicks, 'count')}</td>
                  <td className="px-3 py-2 text-end tabular-nums text-muted">{c.clicks ? money(c.cost / c.clicks, a.currency) : '–'}</td>
                  <td className="px-3 py-2 text-end tabular-nums">{fmt(c.conversions, 'count')}</td>
                  <td className="px-3 py-2 text-end tabular-nums text-muted">{c.conversions ? money(c.cost / c.conversions, a.currency) : '–'}</td>
                  <td className="px-3 py-2 text-end tabular-nums text-muted">{c.value ? money(c.value, a.currency) : '–'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {(hidden > 0 || all) && (
        <button type="button" onClick={() => setAll(!all)} className="mt-2 text-[12.5px] font-medium text-muted underline-offset-2 hover:text-fg hover:underline">
          {all ? t('Alleen actieve campagnes') : t('{0, plural, one {Nog # campagne zonder kosten} other {Nog # campagnes zonder kosten}} tonen', hidden)}
        </button>
      )}
    </section>
  );
}

export function AdsSection() {
  const [days, setDays] = useState<7 | 30 | 90>(() => (Number(localStorage.getItem('tb_dash_days')) as 7 | 30 | 90) || 30);
  const [data, setData] = useState<AdsDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useTicker(30_000);
  const load = useCallback(
    async (refresh = false) => {
      setBusy(true);
      try {
        setData(await api.get<AdsDetail>(`/dashboard/ads?days=${days}${refresh ? '&refresh=1' : ''}`));
        setError('');
      } catch (e: any) {
        setError(e?.message || String(e));
      } finally {
        setBusy(false);
      }
    },
    [days],
  );
  useEffect(() => {
    localStorage.setItem('tb_dash_days', String(days));
    void load();
    const timer = setInterval(() => void load(), 5 * 60_000);
    const off = on('dashboard.ads', (d: any) => d?.days === days && void load());
    return () => (clearInterval(timer), off());
  }, [days, load]);

  const accounts = data?.accounts || [];
  // An account counts when it costs or cost money, or has a campaign switched on.
  const busyAccount = (a: Account) => a.cost > 0 || a.costBefore > 0 || a.today > 0 || a.campaigns.some((c) => c.status === 'ENABLED');
  const working = accounts.filter(busyAccount);
  const quiet = accounts.filter((a) => !busyAccount(a));
  const sum = (k: keyof Account) => accounts.reduce((s, a) => s + Number(a[k] || 0), 0);
  const cost = sum('cost');
  const conv = sum('conversions');
  return (
    <div className="viz space-y-4" data-testid="dashboard-ads">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="text-lg font-semibold tracking-tight">{t('Advertenties')}</h2>
        <div role="group" aria-label={t('Periode')} className="inline-flex rounded-full bg-surface-2 p-0.5 text-[13px]">
          {([7, 30, 90] as const).map((d) => (
            <button key={d} type="button" onClick={() => setDays(d)} aria-pressed={days === d} className={cx('rounded-full px-3 py-1 font-medium transition-colors', days === d ? 'bg-surface text-fg shadow-sm' : 'text-muted hover:text-fg')}>
              {dagen(d)}
            </button>
          ))}
        </div>
        <div className="ms-auto flex items-center gap-2 text-[12.5px] text-muted" aria-live="polite">
          {data && <span>{t('Bijgewerkt {0}', ago(data.at))}</span>}
          <button type="button" onClick={() => void load(true)} disabled={busy} className="inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 font-medium text-fg/80 transition-colors hover:bg-surface-2 hover:text-fg disabled:opacity-60">
            <RefreshCw className={cx('size-3.5', busy && 'animate-spin')} aria-hidden />
            {busy ? t('Ophalen…') : t('Nu verversen')}
          </button>
        </div>
      </div>
      {error && !data && (
        <div className="flex items-start gap-2.5 rounded-xl bg-surface-2 px-3.5 py-3 text-[13.5px]">
          <AlertCircle className="mt-0.5 size-4 shrink-0 text-warn" aria-hidden /> {t('De advertenties konden niet worden opgehaald: {0}', error)}
        </div>
      )}
      {!data && !error && <div className="tb-glass h-[320px] animate-pulse rounded-2xl" aria-busy />}
      {data && data.state !== 'ok' && (
        <div className="flex items-start gap-2.5 rounded-xl bg-surface-2 px-3.5 py-3 text-[13.5px]">
          <AlertCircle className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden />
          <span>
            {data.note}{' '}
            <a href="#/m/mcp/" className="font-semibold underline-offset-2 hover:underline">
              {t('Openen')}
            </a>
          </span>
        </div>
      )}
      {data?.state === 'ok' && accounts.length > 1 && (
        <div className="grid grid-cols-2 gap-2 md:grid-cols-4" data-testid="ads-total">
          <Num label={t('Vandaag, alle accounts')} value={fmt(sum('today'), 'eur')} sub={t('gisteren {0}', fmt(sum('yesterday'), 'eur'))} />
          <Num label={t('Kosten, {0}', dagen(days))} value={fmt(cost, 'eur')} sub={<Delta now={cost} before={sum('costBefore')} />} />
          <Num label={t('Conversies')} value={fmt(conv, 'count')} sub={conv ? t('{0} per conversie', fmt(cost / conv, 'eur')) : undefined} />
          <Num label={t('Opbrengst (waarde)')} value={fmt(sum('value'), 'eur')} sub={cost ? t('{0}× de kosten', (Math.round((sum('value') / cost) * 100) / 100).toLocaleString()) : undefined} />
        </div>
      )}
      {data?.state === 'ok' && !accounts.length && <p className="text-sm text-muted">{t('Geen Google Ads-accounts met campagnes gevonden.')}</p>}
      {working.map((a) => (
        <AccountCard key={a.id} a={a} days={days} />
      ))}
      {/* Accounts that cost nothing and run nothing (eight accounts on 28 nov 2026, most of them empty): one quiet list. */}
      {quiet.length > 0 && (
        <section className="tb-glass rounded-2xl p-4" data-testid="ads-quiet">
          <h3 className="mb-2 text-[14px] font-semibold">{t('Zonder kosten in deze periode')}</h3>
          <ul className="divide-y divide-line text-[13px]">
            {quiet.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-0.5 py-1.5">
                <span className="font-medium" translate="no">
                  {a.name}
                </span>
                <span className="font-mono text-[11.5px] text-muted">{a.id.replace(/^(\d{3})(\d{3})(\d{4})$/, '$1-$2-$3')}</span>
                <span className="text-muted">{a.campaigns.length ? t('{0, plural, one {# campagne} other {# campagnes}}, geen actief', a.campaigns.length) : t('geen campagnes')}</span>
                <a href={`https://ads.google.com/aw/overview?__c=${a.id}`} target="_blank" rel="noreferrer" className="ms-auto inline-flex items-center gap-1 text-muted hover:text-fg">
                  {t('Openen')} <ExternalLink className="size-3" aria-hidden />
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}
      {data?.state === 'ok' && <p className="text-[12.5px] text-muted">{t('Iets aanpassen (pauzeren, budget, uitsluitingen)? Vraag het je ADS-bot: die laat het je eerst goedkeuren.')}</p>}
    </div>
  );
}
