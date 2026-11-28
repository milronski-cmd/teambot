import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertCircle, ArrowDownRight, ArrowLeft, ArrowUpRight, ExternalLink, RefreshCw, Search } from 'lucide-react';
import { api, on } from '../../lib/api';
import { cx } from '../../components/ui';
import { t } from '../../lib/i18n';
import { BarChart, Legend, LineChart, fmt, useTicker, type Unit } from './charts';

/**
 * Google search per site (28 nov 2026, the owner: "ik kan niet de Search Console van de afgelopen 24 uur zien, en per
 * site kan ik het niet zien"). At the top the last 24 hours over all sites, hour by hour (Search Console's hourly
 * figures, a few hours late); under it every site with its clicks, impressions, CTR and position; a site opens with
 * its own course, what people searched and which pages they found. Server: server/modules/mcp/business.ts.
 */

interface Point {
  d: string;
  v: number;
}
interface Series {
  key: string;
  label: string;
  unit: Unit;
  now: Point[];
  before: Point[];
  total: number;
  totalBefore: number;
}
interface SiteRow {
  site: string;
  label: string;
  clicks: number;
  clicksBefore: number;
  shows: number;
  showsBefore: number;
  ctr: number | null;
  position: number | null;
}
interface Search24 {
  state: 'ok' | 'off' | 'error';
  note?: string;
  at: string;
  from: string | null;
  to: string | null;
  hours: { h: string; clicks: number; shows: number }[];
  sites: { site: string; label: string; clicks: number; shows: number }[];
  clicks?: number;
  shows?: number;
}
interface Business {
  days: number;
  at: string;
  parts: { id: string; state: 'ok' | 'off' | 'error'; note?: string; href?: string; series: Series[]; sites?: SiteRow[]; extra?: Record<string, number | string> }[];
}
interface Top {
  key: string;
  clicks: number;
  shows: number;
  ctr: number;
  position: number;
}
interface SiteDetail {
  site: string;
  label: string;
  days: number;
  from: string;
  to: string;
  at: string;
  total: SiteRow;
  series: Series[];
  queries: Top[];
  pages: Top[];
  last24: Search24 | null;
  errors: string[];
}

const COLOR = 'var(--viz-4)';
const dagen = (n: number) => t('{0, plural, one {# dag} other {# dagen}}', n);
const hourLabel = (d: string, long = false) => {
  const x = new Date(d);
  return long ? x.toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : x.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
};
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const pct = (now: number, before: number) => (before ? ((now - before) / Math.abs(before)) * 100 : null);

function Delta({ now, before, invert }: { now: number; before: number; invert?: boolean }) {
  const c = pct(now, before);
  if (c === null) return null;
  // Less than half a percent either way reads as no change (never "−0%").
  if (Math.round(Math.abs(c)) === 0) return <span className="whitespace-nowrap text-[12px] font-semibold tabular-nums text-muted">0%</span>;
  const up = c >= 0;
  const Icon = up ? ArrowUpRight : ArrowDownRight;
  // For the position lower is better: the arrow follows the number, the words say what it means.
  return (
    <span className="inline-flex items-center gap-0.5 whitespace-nowrap text-[12px] text-muted" title={invert ? (up ? 'Lager in Google dan ervoor' : 'Hoger in Google dan ervoor') : undefined}>
      <Icon className="size-3" aria-hidden />
      <span className="font-semibold tabular-nums text-fg">
        {up ? '+' : '−'}
        {Math.abs(c) >= 1000 ? '999+' : Math.round(Math.abs(c))}%
      </span>
    </span>
  );
}

function Panel({ title, right, children, testid }: { title: React.ReactNode; right?: React.ReactNode; children: React.ReactNode; testid: string }) {
  return (
    <section className="tb-glass min-w-0 rounded-2xl p-4" data-testid={testid}>
      <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="flex min-w-0 items-center gap-2 text-[15px] font-semibold">
          <span className="size-2.5 shrink-0 rounded-full" style={{ background: COLOR }} aria-hidden />
          {title}
        </h3>
        <div className="ms-auto">{right}</div>
      </div>
      {children}
    </section>
  );
}

function Note({ text, href }: { text: string; href?: string }) {
  return (
    <div className="flex items-start gap-2.5 rounded-xl bg-surface-2 px-3.5 py-3 text-[13.5px]">
      <AlertCircle className="mt-0.5 size-4 shrink-0 text-muted" aria-hidden />
      <div className="min-w-0 flex-1">
        {text}{' '}
        {href && (
          <a href={href} className="font-semibold underline-offset-2 hover:underline">
            Openen
          </a>
        )}
      </div>
    </div>
  );
}

function Num({ label, value, children }: { label: string; value: string; children?: React.ReactNode }) {
  return (
    <div className="min-w-0 rounded-xl bg-fg/[0.04] px-3.5 py-2.5">
      <div className="text-[12.5px] font-medium text-muted">{label}</div>
      <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2">
        <span className="text-[22px] font-semibold leading-tight tracking-tight tabular-nums">{value}</span>
        {children}
      </div>
    </div>
  );
}

/** The last 24 hours (all sites, or one): two numbers and the clicks per hour. */
function Last24({ data, compact }: { data: Search24 | null; compact?: boolean }) {
  if (!data) return <div className="tb-glass h-[120px] animate-pulse rounded-2xl" aria-busy />;
  if (data.state !== 'ok') return <Note text={data.note || 'Nog geen cijfers per uur.'} href="#/m/mcp/" />;
  if (!data.from || !data.to) return <Note text={data.note || 'Google heeft nog geen cijfers per uur.'} />;
  return (
    <div className="space-y-3">
      <div className={cx('grid gap-2', compact ? 'grid-cols-2' : 'grid-cols-2 sm:grid-cols-3')}>
        <Num label={t('Klikken')} value={fmt(data.clicks || 0, 'count')} />
        <Num label={t('Keer getoond')} value={fmt(data.shows || 0, 'count')} />
        {!compact && <Num label={t('Doorklik (CTR)')} value={data.shows ? `${(Math.round(((data.clicks || 0) / data.shows) * 1000) / 10).toLocaleString()}%` : '–'} />}
      </div>
      <BarChart series={[{ key: 'klik', label: t('Klikken'), color: COLOR, points: data.hours.map((h) => ({ d: h.h, v: h.clicks })) }]} unit="count" height={compact ? 150 : 180} label={t('Klikken uit Google per uur, laatste 24 uur')} xFormat={hourLabel} />
      <p className="text-[12.5px] text-muted">{t('Van {0} tot {1}. Google geeft de cijfers per uur een paar uur later door; ze zijn nog voorlopig.', when(data.from), when(data.to))}</p>
    </div>
  );
}

function TopTable({ title, rows, kind }: { title: string; rows: Top[]; kind: 'query' | 'page' }) {
  return (
    <div className="min-w-0">
      <h4 className="mb-2 text-[13.5px] font-semibold">{title}</h4>
      {!rows.length ? (
        <p className="text-[13px] text-muted">{t('Nog niets in deze periode.')}</p>
      ) : (
        <div className="scroll-thin overflow-x-auto rounded-xl border border-line">
          <table className="w-full text-start text-[13px]">
            <thead className="bg-surface-2 text-xs text-muted">
              <tr>
                <th scope="col" className="px-3 py-2 text-start font-semibold">{kind === 'query' ? t('Zoekwoord') : t('Pagina')}</th>
                <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Klikken')}</th>
                <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Getoond')}</th>
                <th scope="col" className="px-3 py-2 text-end font-semibold">CTR</th>
                <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Positie')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line" translate="no">
              {rows.map((r) => (
                <tr key={r.key}>
                  <td className="max-w-[22rem] truncate px-3 py-1.5" title={r.key}>
                    {kind === 'page' ? (
                      <a href={r.key} target="_blank" rel="noreferrer" className="hover:underline">
                        {r.key.replace(/^https?:\/\/[^/]+/, '') || '/'}
                      </a>
                    ) : (
                      r.key
                    )}
                  </td>
                  <td className="px-3 py-1.5 text-end font-semibold tabular-nums">{fmt(r.clicks, 'count')}</td>
                  <td className="px-3 py-1.5 text-end tabular-nums text-muted">{fmt(r.shows, 'count')}</td>
                  <td className="px-3 py-1.5 text-end tabular-nums text-muted">{r.ctr.toLocaleString()}%</td>
                  <td className="px-3 py-1.5 text-end tabular-nums text-muted">{r.position.toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** One site: its numbers, its course per day, its last 24 hours, and what people searched and found. */
function SiteView({ site, days }: { site: string; days: number }) {
  const [d, setD] = useState<SiteDetail | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    setD(null);
    setError('');
    api.get<SiteDetail>(`/dashboard/site?site=${encodeURIComponent(site)}&days=${days}`).then(
      (x) => alive && setD(x),
      (e) => alive && setError(e?.message || String(e)),
    );
    return () => {
      alive = false;
    };
  }, [site, days]);
  const scUrl = `https://search.google.com/search-console/performance/search-analytics?resource_id=${encodeURIComponent(site)}`;
  const klik = d?.series.find((s) => s.key === 'klikken');
  return (
    <div className="space-y-4" data-testid="dashboard-site">
      <div className="flex flex-wrap items-center gap-3">
        <a href="#/dashboard/sites" className="inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium text-muted transition-colors hover:bg-surface-2 hover:text-fg">
          <ArrowLeft className="size-4" aria-hidden /> {t('Alle sites')}
        </a>
        <h2 className="min-w-0 truncate text-lg font-semibold tracking-tight" translate="no">
          {d?.label || site.replace(/^sc-domain:/, '').replace(/^https?:\/\//, '').replace(/\/$/, '')}
        </h2>
        <a href={scUrl} target="_blank" rel="noreferrer" className="ms-auto inline-flex items-center gap-1.5 text-[13px] font-medium text-muted hover:text-fg">
          {t('In Search Console')} <ExternalLink className="size-3.5" aria-hidden />
        </a>
      </div>
      {error && <Note text={t('De cijfers van deze site konden niet worden opgehaald: {0}', error)} />}
      {!d && !error && <div className="tb-glass h-[320px] animate-pulse rounded-2xl" aria-busy />}
      {d && (
        <>
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            <Num label={t('Klikken, {0}', dagen(days))} value={fmt(d.total.clicks, 'count')}>
              <Delta now={d.total.clicks} before={d.total.clicksBefore} />
            </Num>
            <Num label={t('Keer getoond')} value={fmt(d.total.shows, 'count')}>
              <Delta now={d.total.shows} before={d.total.showsBefore} />
            </Num>
            <Num label={t('Doorklik (CTR)')} value={d.total.ctr === null ? '–' : `${d.total.ctr.toLocaleString()}%`} />
            <Num label={t('Gemiddelde positie')} value={d.total.position === null ? '–' : d.total.position.toLocaleString()} />
          </div>
          <div className="grid gap-4 xl:grid-cols-2">
            <Panel title={t('Klikken per dag')} testid="site-chart" right={<Legend items={[{ label: dagen(days), color: COLOR }, { label: t('periode ervoor'), dashed: true }]} />}>
              {klik ? <LineChart series={[{ key: 'klik', label: t('Klikken'), color: COLOR, points: klik.now, ghost: klik.before }]} unit="count" label={t('Klikken uit Google per dag, {0}', dagen(days))} /> : null}
              <p className="mt-2 text-[12.5px] text-muted">{t('Tot en met gisteren; de laatste dagen zijn nog voorlopig.')}</p>
            </Panel>
            <Panel title={t('Laatste 24 uur')} testid="site-24h">
              <Last24 data={d.last24} compact />
            </Panel>
          </div>
          <div className="tb-glass grid gap-5 rounded-2xl p-4 xl:grid-cols-2">
            <TopTable title={t('Waar mensen op zochten')} rows={d.queries} kind="query" />
            <TopTable title={t('Welke pagina’s ze vonden')} rows={d.pages} kind="page" />
          </div>
        </>
      )}
    </div>
  );
}

export function SitesSection({ site }: { site?: string }) {
  const [days, setDays] = useState<7 | 30 | 90>(() => (Number(localStorage.getItem('tb_dash_days')) as 7 | 30 | 90) || 30);
  const [biz, setBiz] = useState<Business | null>(null);
  const [h24, setH24] = useState<Search24 | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [q, setQ] = useState('');
  useTicker(30_000);

  const load = useCallback(
    async (refresh = false) => {
      setBusy(true);
      const r = refresh ? '&refresh=1' : '';
      await Promise.all([
        api.get<Business>(`/dashboard/business?days=${days}${r}`).then(
          (x) => (setBiz(x), setError('')),
          (e) => setError(e?.message || String(e)),
        ),
        api.get<Search24>(`/dashboard/search24${refresh ? '?refresh=1' : ''}`).then(setH24, (e) => setH24({ state: 'error', note: e?.message || String(e), at: new Date().toISOString(), from: null, to: null, hours: [], sites: [] })),
      ]);
      setBusy(false);
    },
    [days],
  );
  useEffect(() => {
    localStorage.setItem('tb_dash_days', String(days));
    void load();
    const timer = setInterval(() => void load(), 5 * 60_000);
    const off1 = on('dashboard.business', (d: any) => d?.days === days && void load());
    const off2 = on('dashboard.search24', () => void api.get<Search24>('/dashboard/search24').then(setH24, () => {}));
    return () => (clearInterval(timer), off1(), off2());
  }, [days, load]);

  const zoek = biz?.parts.find((p) => p.id === 'zoeken');
  const last = useMemo(() => new Map((h24?.sites || []).map((s) => [s.site, s])), [h24]);
  const list = (zoek?.sites || []).filter((s) => !q.trim() || s.label.toLowerCase().includes(q.trim().toLowerCase()));

  const header = (
    <div className="flex flex-wrap items-center gap-3">
      <h2 className="text-lg font-semibold tracking-tight">{t('Sites in Google')}</h2>
      <div role="group" aria-label={t('Periode')} className="inline-flex rounded-full bg-surface-2 p-0.5 text-[13px]">
        {([7, 30, 90] as const).map((d) => (
          <button key={d} type="button" onClick={() => setDays(d)} aria-pressed={days === d} className={cx('rounded-full px-3 py-1 font-medium transition-colors', days === d ? 'bg-surface text-fg shadow-sm' : 'text-muted hover:text-fg')}>
            {dagen(d)}
          </button>
        ))}
      </div>
      <button type="button" onClick={() => void load(true)} disabled={busy} className="ms-auto inline-flex h-8 items-center gap-1.5 rounded-full px-2.5 text-[12.5px] font-medium text-fg/80 transition-colors hover:bg-surface-2 hover:text-fg disabled:opacity-60">
        <RefreshCw className={cx('size-3.5', busy && 'animate-spin')} aria-hidden />
        {busy ? t('Ophalen…') : t('Nu verversen')}
      </button>
    </div>
  );

  if (site)
    return (
      <div className="viz space-y-4">
        {header}
        <SiteView site={site} days={days} />
      </div>
    );

  return (
    <div className="viz space-y-4" data-testid="dashboard-sites">
      {header}
      <Panel title={t('Laatste 24 uur, alle sites')} testid="sites-24h">
        <Last24 data={h24} />
      </Panel>

      <Panel
        title={t('Per site')}
        testid="sites-table"
        right={
          <label className="relative block">
            <Search className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted" aria-hidden />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('Zoek een site')} aria-label={t('Zoek een site')} className="h-8 w-48 rounded-full border border-line bg-surface ps-8 pe-3 text-[13px] outline-none placeholder:text-muted focus:border-line-strong" />
          </label>
        }
      >
        {error && !biz && <Note text={t('De cijfers konden niet worden opgehaald: {0}', error)} />}
        {!biz && !error && <div className="h-[240px] animate-pulse rounded-xl bg-surface-2" aria-busy />}
        {zoek && zoek.state !== 'ok' && <Note text={zoek.note || t('Nog geen cijfers.')} href={zoek.href} />}
        {zoek?.state === 'ok' && (
          <>
            <div className="scroll-thin overflow-x-auto rounded-xl border border-line">
              <table className="w-full min-w-[720px] text-start text-[13px]">
                <thead className="bg-surface-2 text-xs text-muted">
                  <tr>
                    <th scope="col" className="px-3 py-2 text-start font-semibold">{t('Site')}</th>
                    <th scope="col" className="px-3 py-2 text-end font-semibold">{t('24 uur: klikken')}</th>
                    <th scope="col" className="px-3 py-2 text-end font-semibold">{t('24 uur: getoond')}</th>
                    <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Klikken, {0}', dagen(days))}</th>
                    <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Getoond')}</th>
                    <th scope="col" className="px-3 py-2 text-end font-semibold">CTR</th>
                    <th scope="col" className="px-3 py-2 text-end font-semibold">{t('Positie')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {list.map((s) => {
                    const l = last.get(s.site);
                    const href = `#/dashboard/sites/${encodeURIComponent(s.site)}`;
                    return (
                      <tr key={s.site} className="cursor-pointer transition-colors hover:bg-surface-2" onClick={() => (location.hash = href)} data-testid="sites-row">
                        <td className="max-w-[18rem] truncate px-3 py-2 font-medium" translate="no">
                          <a href={href} className="hover:underline" onClick={(e) => e.stopPropagation()}>
                            {s.label}
                          </a>
                        </td>
                        <td className="px-3 py-2 text-end font-semibold tabular-nums">{l ? fmt(l.clicks, 'count') : '–'}</td>
                        <td className="px-3 py-2 text-end tabular-nums text-muted">{l ? fmt(l.shows, 'count') : '–'}</td>
                        <td className="px-3 py-2 text-end tabular-nums">
                          <span className="font-semibold">{fmt(s.clicks, 'count')}</span> <Delta now={s.clicks} before={s.clicksBefore} />
                        </td>
                        <td className="px-3 py-2 text-end tabular-nums text-muted">{fmt(s.shows, 'count')}</td>
                        <td className="px-3 py-2 text-end tabular-nums text-muted">{s.ctr === null ? '–' : `${s.ctr.toLocaleString()}%`}</td>
                        <td className="px-3 py-2 text-end tabular-nums text-muted">{s.position === null ? '–' : s.position.toLocaleString()}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p className="mt-2 text-[12.5px] text-muted">
              {zoek.extra?.vers
                ? t('{0} tot en met gisteren, vergeleken met evenveel dagen ervoor; de laatste dagen zijn nog voorlopig. Klik op een site voor de zoekwoorden en pagina’s.', dagen(days))
                : t('Google gaf alleen de definitieve cijfers: die lopen 3 dagen achter. Klik op een site voor de zoekwoorden en pagina’s.')}
            </p>
          </>
        )}
      </Panel>
    </div>
  );
}
