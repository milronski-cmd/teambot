import type { Ctx } from '../../core/types.js';
import { ah, bad, notFound, user } from '../../core/http.js';
import type { ConnectionRow } from './db.js';
import type { McpManager } from './runtime.js';
import { googleConns } from './google.js';
import { bankConn } from './bank.js';

/**
 * The business on the dashboard (24 Nov 2026, the owner: "het dashboard … altijd actueel en mooie grafieken, duidelijke
 * onderscheiding"): revenue (Stripe), advertising (Google Ads), visitors (Analytics), search (Search Console) and money
 * (bank), per day over a period, with the period before it to compare. Read through the same tools the bots use (the
 * connections under Apps), only reading tools. Kept per user for REFRESH_MS and refreshed in the background while
 * TeamBot runs, so the dashboard opens at once and is never older than that.
 */

export interface Point {
  d: string; // YYYY-MM-DD
  v: number;
}
export interface Series {
  key: string;
  label: string;
  unit: 'eur' | 'count' | 'pct';
  now: Point[];
  before: Point[];
  total: number;
  totalBefore: number;
}
export interface Part {
  id: 'omzet' | 'ads' | 'bezoekers' | 'zoeken' | 'bank';
  state: 'ok' | 'off' | 'error';
  /** Why a part shows nothing, in the owner's words, and where to fix it. */
  note?: string;
  href?: string;
  series: Series[];
  /** Extra rows under a part: the sites, the ad accounts, the accounts. */
  rows?: { label: string; value: number; before?: number; unit: Series['unit'] }[];
  /** Google search: every site with its clicks, impressions, CTR and position. */
  sites?: SiteRow[];
  extra?: Record<string, number | string>;
}
export interface Business {
  days: number;
  from: string;
  to: string;
  at: string;
  parts: Part[];
}

/** One Search Console site over the period (clicks, impressions, CTR, average position) and the period before. */
export interface SiteRow {
  site: string;
  label: string;
  clicks: number;
  clicksBefore: number;
  shows: number;
  showsBefore: number;
  /** Percent, one decimal; null without impressions. */
  ctr: number | null;
  /** Average position weighted by impressions; null without impressions. */
  position: number | null;
}

/** The last 24 hours in Google, from Search Console's hourly figures (they come a few hours late). */
export interface Search24 {
  state: 'ok' | 'off' | 'error';
  note?: string;
  at: string;
  /** Start and end of the 24 hours shown (ISO); null when Google has no hourly figures yet. */
  from: string | null;
  to: string | null;
  hours: { h: string; clicks: number; shows: number }[];
  sites: { site: string; label: string; clicks: number; shows: number }[];
  clicks?: number;
  shows?: number;
}

export interface AdsCampaign {
  id: string;
  name: string;
  /** ENABLED, PAUSED or REMOVED (Google's words; the page says them in Dutch). */
  status: string;
  /** SEARCH, PERFORMANCE_MAX, SHOPPING … */
  type: string;
  /** Daily budget; null when Google did not say. */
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
export interface AdsAccount {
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
  campaigns: AdsCampaign[];
}
export interface AdsDetail {
  state: 'ok' | 'off' | 'error';
  note?: string;
  days: number;
  from: string;
  to: string;
  at: string;
  accounts: AdsAccount[];
}

export const siteLabel = (site: string) => site.replace(/^sc-domain:/, '').replace(/^https?:\/\//, '').replace(/\/$/, '');
const round = (v: number, d = 2) => Math.round(v * 10 ** d) / 10 ** d;
const isoDay = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

/**
 * One site's totals from its Search Console rows per date: the period (from … until) against as many days of the
 * period before (so a period that ends yesterday is not compared with a whole one).
 */
export function siteRow(site: string, rows: any[], r: { from: string; prevFrom: string }, until?: string): SiteRow {
  const end = until || '9999-12-31';
  let n = 0;
  for (let d = r.from; d <= end && n < 400; d = addDays(d, 1)) n++;
  const beforeEnd = addDays(r.prevFrom, Math.max(0, n - 1));
  let clicks = 0;
  let clicksBefore = 0;
  let shows = 0;
  let showsBefore = 0;
  let posW = 0;
  for (const x of rows) {
    const d = String(x?.keys?.[0] || '');
    const c = Number(x?.clicks || 0);
    const s = Number(x?.impressions || 0);
    if (d >= r.from && d <= end) {
      clicks += c;
      shows += s;
      posW += Number(x?.position || 0) * s;
    } else if (d >= r.prevFrom && d <= beforeEnd && d < r.from) {
      clicksBefore += c;
      showsBefore += s;
    }
  }
  return { site, label: siteLabel(site), clicks, clicksBefore, shows, showsBefore, ctr: shows ? round((clicks / shows) * 100, 1) : null, position: shows ? round(posW / shows, 1) : null };
}

/** Search Console rows per hour ("2026-11-28T09:00:00-08:00") as epoch ms with their numbers. */
export function hourRows(rows: any[]): { at: number; clicks: number; shows: number }[] {
  return (rows || []).map((x) => ({ at: Date.parse(String(x?.keys?.[0] || '')), clicks: Number(x?.clicks || 0), shows: Number(x?.impressions || 0) })).filter((x) => Number.isFinite(x.at));
}

/**
 * The last 24 hours for which Google has hourly figures (they come a few hours late), per hour over all sites and per
 * site. The 24 hours end with the latest hour any site has figures for.
 */
export function last24(per: { site: string; rows: { at: number; clicks: number; shows: number }[] }[], now = Date.now()): Search24 {
  const latest = Math.max(0, ...per.flatMap((p) => p.rows.map((x) => x.at)));
  const zero = per.map((p) => ({ site: p.site, label: siteLabel(p.site), clicks: 0, shows: 0 }));
  if (!latest) return { state: 'ok', note: 'Google heeft nog geen cijfers per uur.', at: new Date(now).toISOString(), from: null, to: null, hours: [], sites: zero, clicks: 0, shows: 0 };
  const end = latest + 3_600_000;
  const start = end - 24 * 3_600_000;
  const hours = Array.from({ length: 24 }, (_, i) => ({ h: new Date(start + i * 3_600_000).toISOString(), clicks: 0, shows: 0 }));
  const sites = per.map((p) => {
    let clicks = 0;
    let shows = 0;
    for (const x of p.rows) {
      if (x.at < start || x.at >= end) continue;
      const i = Math.floor((x.at - start) / 3_600_000);
      hours[i].clicks += x.clicks;
      hours[i].shows += x.shows;
      clicks += x.clicks;
      shows += x.shows;
    }
    return { site: p.site, label: siteLabel(p.site), clicks, shows };
  });
  sites.sort((a, b) => b.clicks - a.clicks || b.shows - a.shows || a.label.localeCompare(b.label));
  return { state: 'ok', at: new Date(now).toISOString(), from: new Date(start).toISOString(), to: new Date(end).toISOString(), hours, sites, clicks: sites.reduce((s, x) => s + x.clicks, 0), shows: sites.reduce((s, x) => s + x.shows, 0) };
}

const micros = (v: unknown) => Number(v || 0) / 1e6;

/** One Google Ads account from its GAQL rows: every campaign (also paused ones) with its money and results. */
export function adsAccount(meta: { id: string; name: string; currency: string }, q: { list: any[]; period: any[]; before: any[]; today: any[]; yesterday: any[] }): AdsAccount {
  const byId = new Map<string, AdsCampaign>();
  const get = (x: any) => {
    const id = String(x?.campaign?.id || x?.campaign?.resourceName || '');
    let c = byId.get(id);
    if (!c) {
      c = { id, name: String(x?.campaign?.name || id), status: '', type: '', budget: null, cost: 0, costBefore: 0, clicks: 0, impressions: 0, conversions: 0, value: 0, today: 0, yesterday: 0, todayClicks: 0, todayConversions: 0 };
      byId.set(id, c);
    }
    return c;
  };
  for (const x of q.list) {
    const c = get(x);
    c.name = String(x?.campaign?.name || c.name);
    c.status = String(x?.campaign?.status || '');
    c.type = String(x?.campaign?.advertisingChannelType || '');
    c.budget = x?.campaignBudget?.amountMicros !== undefined ? round(micros(x.campaignBudget.amountMicros)) : null;
  }
  let clicksBefore = 0;
  let conversionsBefore = 0;
  let valueBefore = 0;
  for (const x of q.period) {
    const c = get(x);
    c.cost += micros(x?.metrics?.costMicros);
    c.clicks += Number(x?.metrics?.clicks || 0);
    c.impressions += Number(x?.metrics?.impressions || 0);
    c.conversions += Number(x?.metrics?.conversions || 0);
    c.value += Number(x?.metrics?.conversionsValue || 0);
  }
  for (const x of q.before) {
    const c = get(x);
    c.costBefore += micros(x?.metrics?.costMicros);
    clicksBefore += Number(x?.metrics?.clicks || 0);
    conversionsBefore += Number(x?.metrics?.conversions || 0);
    valueBefore += Number(x?.metrics?.conversionsValue || 0);
  }
  for (const x of q.today) {
    const c = get(x);
    c.today += micros(x?.metrics?.costMicros);
    c.todayClicks += Number(x?.metrics?.clicks || 0);
    c.todayConversions += Number(x?.metrics?.conversions || 0);
  }
  for (const x of q.yesterday) get(x).yesterday += micros(x?.metrics?.costMicros);
  const campaigns = [...byId.values()]
    .map((c) => ({ ...c, status: c.status || 'REMOVED', cost: round(c.cost), costBefore: round(c.costBefore), value: round(c.value), conversions: round(c.conversions, 1), today: round(c.today), yesterday: round(c.yesterday), todayConversions: round(c.todayConversions, 1) }))
    // Removed campaigns only while they still cost something in the period.
    .filter((c) => c.status !== 'REMOVED' || c.cost > 0 || c.costBefore > 0)
    .sort((a, b) => Number(b.status === 'ENABLED') - Number(a.status === 'ENABLED') || b.cost - a.cost || a.name.localeCompare(b.name));
  const tot = (k: keyof AdsCampaign) => campaigns.reduce((s, c) => s + Number(c[k] || 0), 0);
  return {
    ...meta,
    cost: round(tot('cost')),
    costBefore: round(tot('costBefore')),
    clicks: tot('clicks'),
    clicksBefore,
    impressions: tot('impressions'),
    conversions: round(tot('conversions'), 1),
    conversionsBefore: round(conversionsBefore, 1),
    value: round(tot('value')),
    valueBefore: round(valueBefore),
    today: round(tot('today')),
    yesterday: round(tot('yesterday')),
    todayClicks: tot('todayClicks'),
    todayConversions: round(tot('todayConversions'), 1),
    campaigns,
  };
}

const REFRESH_MS = 30 * 60_000;
const cache = new Map<string, { at: number; days: number; data: Business; running?: Promise<Business> }>();

const iso = (d: Date) => d.toISOString().slice(0, 10);
function addDays(day: string, n: number) {
  const d = new Date(day + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
}
function daysOf(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}
/** A full row of days (missing days are 0) from a map day → value. */
function line(days: string[], m: Map<string, number>): Point[] {
  return days.map((d) => ({ d, v: Math.round((m.get(d) || 0) * 100) / 100 }));
}
const add = (m: Map<string, number>, d: string, v: number) => m.set(d, (m.get(d) || 0) + (Number.isFinite(v) ? v : 0));
const sum = (p: Point[]) => Math.round(p.reduce((s, x) => s + x.v, 0) * 100) / 100;

export function businessRanges(days: number, today = new Date()) {
  const to = iso(today);
  const from = addDays(to, -(days - 1));
  const prevTo = addDays(from, -1);
  const prevFrom = addDays(prevTo, -(days - 1));
  return { from, to, prevFrom, prevTo, now: daysOf(from, to), before: daysOf(prevFrom, prevTo) };
}

/** Make a series of the period and the one before it, out of one map over both. */
export function seriesOf(key: string, label: string, unit: Series['unit'], m: Map<string, number>, r: ReturnType<typeof businessRanges>): Series {
  const now = line(r.now, m);
  const before = line(r.before, m);
  return { key, label, unit, now, before, total: sum(now), totalBefore: sum(before) };
}

export function registerBusiness(ctx: Ctx, mgr: McpManager) {
  async function tool(c: ConnectionRow, name: string, args: any): Promise<any> {
    const res: any = await mgr.use(c, (cl) => cl.callTool({ name, arguments: args }, { timeout: 90_000 }));
    const text = (res?.content || []).map((x: any) => x?.text || '').join('');
    if (res?.isError) throw new Error(text.slice(0, 400) || 'fout');
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
  const conns = (userId: string) => ctx.store.find<ConnectionRow>('mcp_connections', { user_id: userId }).filter((c) => c.enabled);
  /** Run a few at a time: Google and the bank allow some, not dozens at once. */
  async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>) {
    const q = [...items];
    await Promise.all(Array.from({ length: Math.min(n, q.length) }, async () => {
      while (q.length) await fn(q.shift()!).catch(() => {});
    }));
  }

  async function omzet(userId: string, r: ReturnType<typeof businessRanges>): Promise<Part> {
    const c = conns(userId).find((x) => /stripe/i.test(x.catalog_id || '') || /stripe/i.test(x.name));
    if (!c) return { id: 'omzet', state: 'off', note: 'Koppel Stripe onder Apps om je omzet te zien.', href: '#/m/mcp/', series: [] };
    try {
      const acc = await tool(c, 'list_available_accounts_or_orgs', {});
      const ctxId = acc?.accounts?.find((a: any) => a.livemode)?.stripe_context || acc?.accounts?.[0]?.stripe_context;
      if (!ctxId) throw new Error('geen Stripe-account gevonden');
      const gross = new Map<string, number>();
      const orders = new Map<string, number>();
      const since = Math.floor(new Date(r.prevFrom + 'T00:00:00Z').getTime() / 1000);
      let after: string | undefined;
      for (let page = 0; page < 30; page++) {
        const res = await tool(c, 'stripe_api_read', {
          stripe_api_operation_id: 'GetCharges',
          parameters: { limit: 100, 'created[gte]': since, ...(after ? { starting_after: after } : {}) },
          stripe_context: ctxId,
          livemode: true,
        });
        const data: any[] = res?.data || [];
        for (const ch of data) {
          if (!ch.paid || ch.status !== 'succeeded') continue;
          const d = iso(new Date(ch.created * 1000));
          const cur = String(ch.currency || 'eur').toLowerCase();
          if (cur !== 'eur') continue;
          add(gross, d, (ch.amount - (ch.amount_refunded || 0)) / 100);
          add(orders, d, 1);
        }
        if (!res?.has_more || !data.length) break;
        after = data[data.length - 1].id;
      }
      return { id: 'omzet', state: 'ok', series: [seriesOf('omzet', 'Omzet', 'eur', gross, r), seriesOf('orders', 'Betalingen', 'count', orders, r)] };
    } catch (e: any) {
      return { id: 'omzet', state: 'error', note: `Stripe gaf geen cijfers: ${String(e?.message || e).slice(0, 200)}`, href: '#/m/mcp/', series: [] };
    }
  }

  async function ads(userId: string, r: ReturnType<typeof businessRanges>): Promise<Part> {
    const gs = googleConns(ctx, userId).filter((c) => c.enabled);
    if (!gs.length) return { id: 'ads', state: 'off', note: 'Koppel Google onder Apps om je advertenties te zien.', href: '#/m/mcp/', series: [] };
    const cost = new Map<string, number>();
    const clicks = new Map<string, number>();
    const conv = new Map<string, number>();
    const rows: Part['rows'] = [];
    let lastError = '';
    let anyOk = false;
    const seen = new Set<string>();
    for (const g of gs) {
      let ids: string[] = [];
      try {
        const res = await tool(g, 'ads_customers', {});
        ids = (res?.resourceNames || []).map((x: string) => x.split('/')[1]).filter((x: string) => x && !seen.has(x));
      } catch (e: any) {
        lastError = String(e?.message || e);
        continue;
      }
      ids.forEach((x) => seen.add(x));
      await pool(ids, 3, async (id) => {
        try {
          const q = `SELECT customer.descriptive_name, customer.manager, segments.date, metrics.cost_micros, metrics.clicks, metrics.conversions FROM customer WHERE segments.date BETWEEN '${r.prevFrom}' AND '${r.to}'`;
          let token: string | undefined;
          let name = id;
          let mine = 0;
          let mineBefore = 0;
          for (let page = 0; page < 10; page++) {
            const res = await tool(g, 'ads_query', { customer: id, query: q, ...(token ? { pageToken: token } : {}) });
            const list: any[] = res?.results || (Array.isArray(res) ? res.flatMap((b: any) => b.results || []) : []);
            for (const x of list) {
              if (x.customer?.manager) continue;
              name = x.customer?.descriptiveName || name;
              const d = x.segments?.date;
              const eur = Number(x.metrics?.costMicros || 0) / 1e6;
              add(cost, d, eur);
              add(clicks, d, Number(x.metrics?.clicks || 0));
              add(conv, d, Number(x.metrics?.conversions || 0));
              if (d >= r.from) mine += eur;
              else mineBefore += eur;
            }
            token = res?.nextPageToken;
            if (!token) break;
          }
          anyOk = true;
          if (mine || mineBefore) rows.push({ label: name, value: Math.round(mine * 100) / 100, before: Math.round(mineBefore * 100) / 100, unit: 'eur' });
        } catch (e: any) {
          lastError = String(e?.message || e);
        }
      });
    }
    if (!anyOk) {
      const token = /test accounts|developer token|developer-token/i.test(lastError);
      return {
        id: 'ads',
        state: 'error',
        note: token ? 'Google Ads geeft alleen cijfers met je developer token. Vul die in onder Apps › Google › Google Ads.' : `Google Ads gaf geen cijfers: ${lastError.slice(0, 200)}`,
        href: '#/m/mcp/',
        series: [],
      };
    }
    rows.sort((a, b) => b.value - a.value);
    return { id: 'ads', state: 'ok', series: [seriesOf('kosten', 'Advertentiekosten', 'eur', cost, r), seriesOf('klikken', 'Klikken', 'count', clicks, r), seriesOf('conversies', 'Conversies', 'count', conv, r)], rows };
  }

  async function bezoekers(userId: string, r: ReturnType<typeof businessRanges>): Promise<Part> {
    const gs = googleConns(ctx, userId).filter((c) => c.enabled);
    if (!gs.length) return { id: 'bezoekers', state: 'off', note: 'Koppel Google onder Apps om je bezoekers te zien.', href: '#/m/mcp/', series: [] };
    const users = new Map<string, number>();
    const rows: Part['rows'] = [];
    const seen = new Set<string>();
    let lastError = '';
    let anyOk = false;
    for (const g of gs) {
      let props: { id: string; name: string }[] = [];
      try {
        const res = await tool(g, 'ga_properties', {});
        props = (res?.accountSummaries || []).flatMap((a: any) => (a.propertySummaries || []).map((p: any) => ({ id: String(p.property).split('/')[1], name: p.displayName })));
      } catch (e: any) {
        lastError = String(e?.message || e);
        continue;
      }
      props = props.filter((p) => p.id && !seen.has(p.id));
      props.forEach((p) => seen.add(p.id));
      await pool(props, 3, async (p) => {
        try {
          const res = await tool(g, 'ga_report', { property: p.id, metrics: ['activeUsers'], dimensions: ['date'], start: r.prevFrom, end: r.to, limit: 1000 });
          let mine = 0;
          let mineBefore = 0;
          for (const row of res?.rows || []) {
            const raw = String(row.dimensionValues?.[0]?.value || '');
            const d = `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}`;
            const v = Number(row.metricValues?.[0]?.value || 0);
            add(users, d, v);
            if (d >= r.from) mine += v;
            else mineBefore += v;
          }
          anyOk = true;
          if (mine || mineBefore) rows.push({ label: p.name, value: mine, before: mineBefore, unit: 'count' });
        } catch (e: any) {
          lastError = String(e?.message || e);
        }
      });
    }
    if (!anyOk) return { id: 'bezoekers', state: 'error', note: `Analytics gaf geen cijfers: ${lastError.slice(0, 200)}`, href: '#/m/mcp/', series: [] };
    rows.sort((a, b) => b.value - a.value);
    return { id: 'bezoekers', state: 'ok', series: [seriesOf('bezoekers', 'Bezoekers', 'count', users, r)], rows };
  }

  /** The Search Console sites of every Google account, each with the connection that can read it. */
  async function gscSites(userId: string): Promise<{ sites: { site: string; conn: ConnectionRow }[]; error: string }> {
    const out: { site: string; conn: ConnectionRow }[] = [];
    let error = '';
    for (const g of googleConns(ctx, userId).filter((c) => c.enabled)) {
      try {
        const res = await tool(g, 'gsc_sites', {});
        for (const s of res?.siteEntry || []) if (s.permissionLevel !== 'siteUnverifiedUser' && !out.some((x) => x.site === s.siteUrl)) out.push({ site: s.siteUrl, conn: g });
      } catch (e: any) {
        error = String(e?.message || e);
      }
    }
    return { sites: out, error };
  }

  async function zoeken(userId: string, r: ReturnType<typeof businessRanges>): Promise<Part> {
    const gs = googleConns(ctx, userId).filter((c) => c.enabled);
    if (!gs.length) return { id: 'zoeken', state: 'off', note: 'Koppel Google onder Apps om te zien hoe je gevonden wordt.', href: '#/m/mcp/', series: [] };
    const clicks = new Map<string, number>();
    const shows = new Map<string, number>();
    const rows: Part['rows'] = [];
    const sites: SiteRow[] = [];
    const raw: { site: string; rows: any[] }[] = [];
    const { sites: list, error } = await gscSites(userId);
    let lastError = error;
    let anyOk = false;
    // 28 nov 2026, the owner: the figures were three days behind. "all" includes Google's fresh (still provisional)
    // figures up to today; a property that refuses it is read the old way (final figures only).
    let fresh = true;
    await pool(list, 4, async ({ site, conn }) => {
      try {
        let res: any;
        try {
          res = await tool(conn, 'gsc_search_analytics', { site, dimensions: ['date'], start: r.prevFrom, end: r.to, dataState: 'all', limit: 1000 });
        } catch {
          fresh = false;
          res = await tool(conn, 'gsc_search_analytics', { site, dimensions: ['date'], start: r.prevFrom, end: r.to, limit: 1000 });
        }
        for (const x of res?.rows || []) {
          const d = x.keys?.[0];
          add(clicks, d, Number(x.clicks || 0));
          add(shows, d, Number(x.impressions || 0));
        }
        anyOk = true;
        raw.push({ site, rows: res?.rows || [] });
      } catch (e: any) {
        lastError = String(e?.message || e);
      }
    });
    if (!anyOk) return { id: 'zoeken', state: 'error', note: `Search Console gaf geen cijfers: ${lastError.slice(0, 200)}`, href: '#/m/mcp/', series: [] };
    // Fresh figures: up to yesterday (today has hardly begun: the last 24 hours have their own view). Final figures
    // only: Google is two or three days behind, and the last days stay empty instead of looking like a drop.
    const until = fresh ? addDays(r.to, -1) : addDays(r.to, -3);
    for (const x of raw) {
      const row = siteRow(x.site, x.rows, r, until);
      sites.push(row);
      if (row.clicks || row.clicksBefore) rows.push({ label: row.label, value: row.clicks, before: row.clicksBefore, unit: 'count' });
    }
    rows.sort((a, b) => b.value - a.value);
    sites.sort((a, b) => b.clicks - a.clicks || b.shows - a.shows || a.label.localeCompare(b.label));
    const cut = (s: Series): Series => ({ ...s, now: s.now.filter((p) => p.d <= until), total: sum(s.now.filter((p) => p.d <= until)), totalBefore: sum(s.before.slice(0, s.now.filter((p) => p.d <= until).length)) });
    return { id: 'zoeken', state: 'ok', series: [cut(seriesOf('klikken', 'Klikken uit Google', 'count', clicks, r)), cut(seriesOf('vertoningen', 'Vertoningen in Google', 'count', shows, r))], rows, sites, extra: { tot: until, vers: fresh ? 1 : 0 } };
  }

  // ---------------- the last 24 hours in Google (hourly), per site ----------------

  const hourCache = new Map<string, { at: number; data: Search24; running?: Promise<Search24> }>();
  const HOUR_REFRESH_MS = 15 * 60_000;

  async function search24(userId: string): Promise<Search24> {
    const { sites: list, error } = await gscSites(userId);
    if (!list.length) return { state: error ? 'error' : 'off', note: error ? `Search Console gaf geen cijfers: ${error.slice(0, 200)}` : 'Koppel Google onder Apps om te zien hoe je gevonden wordt.', at: new Date().toISOString(), from: null, to: null, hours: [], sites: [] };
    const per: { site: string; rows: { at: number; clicks: number; shows: number }[] }[] = [];
    let lastError = '';
    await pool(list, 4, async ({ site, conn }) => {
      try {
        const res = await tool(conn, 'gsc_search_analytics', { site, dimensions: ['hour'], dataState: 'hourly_all', start: isoDay(-3), end: isoDay(0), limit: 200 });
        per.push({ site, rows: hourRows(res?.rows || []) });
      } catch (e: any) {
        lastError = String(e?.message || e);
      }
    });
    if (!per.length) return { state: 'error', note: `Search Console gaf geen cijfers per uur: ${lastError.slice(0, 200)}`, at: new Date().toISOString(), from: null, to: null, hours: [], sites: [] };
    return last24(per);
  }

  function getSearch24(userId: string, force: boolean): Promise<Search24> | Search24 {
    const hit = hourCache.get(userId);
    if (hit?.running) return hit.data && !force ? hit.data : hit.running;
    if (hit && !force && Date.now() - hit.at < HOUR_REFRESH_MS) return hit.data;
    const running = search24(userId)
      .then((data) => (hourCache.set(userId, { at: Date.now(), data }), ctx.events.emit(userId, 'dashboard.search24', { at: data.at }), data))
      .catch((e) => {
        const old = hourCache.get(userId);
        if (old?.data) hourCache.set(userId, { ...old, running: undefined });
        else hourCache.delete(userId);
        throw e;
      });
    hourCache.set(userId, { at: hit?.at || 0, data: hit?.data as Search24, running });
    return hit?.data && !force ? hit.data : running;
  }

  // ---------------- one site: its course, what people searched and which pages they found ----------------

  async function siteDetail(userId: string, site: string, days: number) {
    const { sites: list } = await gscSites(userId);
    const hit = list.find((x) => x.site === site);
    if (!hit) throw notFound('Deze site staat niet in je Search Console');
    const r = businessRanges(days);
    const q = (extra: any) => tool(hit.conn, 'gsc_search_analytics', { site, start: r.from, end: r.to, dataState: 'all', ...extra }).catch((e: any) => ({ error: String(e?.message || e).slice(0, 200) }));
    const [daily, queries, pages, hourly] = await Promise.all([
      tool(hit.conn, 'gsc_search_analytics', { site, dimensions: ['date'], start: r.prevFrom, end: r.to, dataState: 'all', limit: 1000 }).catch(() => tool(hit.conn, 'gsc_search_analytics', { site, dimensions: ['date'], start: r.prevFrom, end: r.to, limit: 1000 })),
      q({ dimensions: ['query'], limit: 15 }),
      q({ dimensions: ['page'], limit: 15 }),
      tool(hit.conn, 'gsc_search_analytics', { site, dimensions: ['hour'], dataState: 'hourly_all', start: isoDay(-3), end: isoDay(0), limit: 200 }).catch(() => null),
    ]);
    const clicks = new Map<string, number>();
    const shows = new Map<string, number>();
    for (const x of daily?.rows || []) {
      add(clicks, x.keys?.[0], Number(x.clicks || 0));
      add(shows, x.keys?.[0], Number(x.impressions || 0));
    }
    const until = addDays(r.to, -1);
    const cut = (s: Series): Series => ({ ...s, now: s.now.filter((p) => p.d <= until), total: sum(s.now.filter((p) => p.d <= until)), totalBefore: sum(s.before.slice(0, s.now.filter((p) => p.d <= until).length)) });
    const top = (res: any) => (res?.rows || []).map((x: any) => ({ key: String(x.keys?.[0] || ''), clicks: Number(x.clicks || 0), shows: Number(x.impressions || 0), ctr: Math.round(Number(x.ctr || 0) * 1000) / 10, position: Math.round(Number(x.position || 0) * 10) / 10 }));
    return {
      site,
      label: siteLabel(site),
      days,
      from: r.from,
      to: until,
      at: new Date().toISOString(),
      total: siteRow(site, daily?.rows || [], r, until),
      series: [cut(seriesOf('klikken', 'Klikken uit Google', 'count', clicks, r)), cut(seriesOf('vertoningen', 'Vertoningen in Google', 'count', shows, r))],
      queries: top(queries),
      pages: top(pages),
      last24: hourly ? last24([{ site, rows: hourRows(hourly?.rows || []) }]) : null,
      errors: [queries?.error, pages?.error].filter(Boolean),
    };
  }

  // ---------------- Google Ads per account and per campaign ----------------

  const adsCache = new Map<string, { at: number; data: AdsDetail; running?: Promise<AdsDetail> }>();

  async function adsDetail(userId: string, days: number): Promise<AdsDetail> {
    const r = businessRanges(days);
    const gs = googleConns(ctx, userId).filter((c) => c.enabled);
    if (!gs.length) return { state: 'off', note: 'Koppel Google onder Apps om je advertenties te zien.', days, from: r.from, to: r.to, at: new Date().toISOString(), accounts: [] };
    const accounts: AdsAccount[] = [];
    const seen = new Set<string>();
    let lastError = '';
    const all = async (g: ConnectionRow, id: string, query: string) => {
      const out: any[] = [];
      let token: string | undefined;
      for (let page = 0; page < 10; page++) {
        const res = await tool(g, 'ads_query', { customer: id, query, ...(token ? { pageToken: token } : {}) });
        out.push(...(res?.results || (Array.isArray(res) ? res.flatMap((b: any) => b.results || []) : [])));
        token = res?.nextPageToken;
        if (!token) break;
      }
      return out;
    };
    for (const g of gs) {
      let ids: string[] = [];
      try {
        const res = await tool(g, 'ads_customers', {});
        ids = (res?.resourceNames || []).map((x: string) => x.split('/')[1]).filter((x: string) => x && !seen.has(x));
      } catch (e: any) {
        lastError = String(e?.message || e);
        continue;
      }
      ids.forEach((x) => seen.add(x));
      await pool(ids, 3, async (id) => {
        try {
          const info = await all(g, id, 'SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.manager FROM customer');
          const c = info[0]?.customer;
          // A manager account has no campaigns of its own (its clients are listed by themselves).
          if (!c || c.manager) return;
          const [list, period, before, today, yesterday] = await Promise.all([
            all(g, id, "SELECT campaign.id, campaign.name, campaign.status, campaign.advertising_channel_type, campaign_budget.amount_micros FROM campaign WHERE campaign.status != 'REMOVED'"),
            all(g, id, `SELECT campaign.id, metrics.cost_micros, metrics.clicks, metrics.impressions, metrics.conversions, metrics.conversions_value FROM campaign WHERE segments.date BETWEEN '${r.from}' AND '${r.to}'`),
            all(g, id, `SELECT campaign.id, metrics.cost_micros, metrics.clicks, metrics.conversions, metrics.conversions_value FROM campaign WHERE segments.date BETWEEN '${r.prevFrom}' AND '${r.prevTo}'`),
            all(g, id, 'SELECT campaign.id, metrics.cost_micros, metrics.clicks, metrics.conversions FROM campaign WHERE segments.date DURING TODAY'),
            all(g, id, 'SELECT campaign.id, metrics.cost_micros, metrics.clicks, metrics.conversions FROM campaign WHERE segments.date DURING YESTERDAY'),
          ]);
          accounts.push(adsAccount({ id, name: c.descriptiveName || id, currency: c.currencyCode || 'EUR' }, { list, period, before, today, yesterday }));
        } catch (e: any) {
          lastError = String(e?.message || e);
        }
      });
    }
    accounts.sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));
    if (!accounts.length && lastError) {
      const token = /test accounts|developer token|developer-token/i.test(lastError);
      return { state: 'error', note: token ? 'Google Ads geeft alleen cijfers met je developer token. Vul die in onder Apps › Google › Google Ads.' : `Google Ads gaf geen cijfers: ${lastError.slice(0, 200)}`, days, from: r.from, to: r.to, at: new Date().toISOString(), accounts: [] };
    }
    return { state: 'ok', days, from: r.from, to: r.to, at: new Date().toISOString(), accounts };
  }

  function getAds(userId: string, days: number, force: boolean): Promise<AdsDetail> | AdsDetail {
    const key = `${userId}:${days}`;
    const hit = adsCache.get(key);
    if (hit?.running) return hit.data && !force ? hit.data : hit.running;
    if (hit && !force && Date.now() - hit.at < HOUR_REFRESH_MS) return hit.data;
    const running = adsDetail(userId, days)
      .then((data) => (adsCache.set(key, { at: Date.now(), data }), ctx.events.emit(userId, 'dashboard.ads', { days, at: data.at }), data))
      .catch((e) => {
        const old = adsCache.get(key);
        if (old?.data) adsCache.set(key, { ...old, running: undefined });
        else adsCache.delete(key);
        throw e;
      });
    adsCache.set(key, { at: hit?.at || 0, data: hit?.data as AdsDetail, running });
    return hit?.data && !force ? hit.data : running;
  }

  async function bank(userId: string, r: ReturnType<typeof businessRanges>): Promise<Part> {
    const c = bankConn(ctx, userId);
    if (!c) return { id: 'bank', state: 'off', note: 'Koppel je bank onder Apps › Bank.', href: '#/m/mcp/', series: [] };
    try {
      const acc = await tool(c, 'bank_accounts', {});
      const accounts: any[] = (acc?.accounts || []).filter((a: any, i: number, all: any[]) => String(a.currency || 'EUR').toUpperCase() === 'EUR' && all.findIndex((x: any) => x.iban === a.iban) === i);
      const inn = new Map<string, number>();
      const out = new Map<string, number>();
      const rows: Part['rows'] = [];
      let balance = 0;
      const bal = await tool(c, 'bank_balances', {});
      const balList: any[] = bal?.accounts || bal?.balances || [];
      for (const a of accounts) {
        // One IBAN can hold several currencies (Revolut): the euro balance of this IBAN.
        const eur = balList.filter((x: any) => x.iban === a.iban).flatMap((x: any) => x.balances || []).find((x: any) => String(x.currency || '').toUpperCase() === 'EUR');
        const amount = Number(eur?.amount ?? 0);
        balance += amount;
        rows.push({ label: `${a.bank} ${String(a.iban || '').slice(-4)}`, value: Math.round(amount * 100) / 100, unit: 'eur' });
      }
      await pool(accounts, 2, async (a) => {
        const res = await tool(c, 'bank_transactions', { account: a.iban, from: r.prevFrom, to: r.to, limit: 1000 });
        for (const t of res?.transactions || res || []) {
          const d = String(t.date || t.booking_date || t.value_date || '').slice(0, 10);
          const v = Number(t.amount ?? 0);
          if (!d) continue;
          if (v >= 0) add(inn, d, v);
          else add(out, d, -v);
        }
      });
      return { id: 'bank', state: 'ok', series: [seriesOf('in', 'Ontvangen', 'eur', inn, r), seriesOf('uit', 'Uitgegeven', 'eur', out, r)], rows, extra: { saldo: Math.round(balance * 100) / 100 } };
    } catch (e: any) {
      return { id: 'bank', state: 'error', note: `De bank gaf geen cijfers: ${String(e?.message || e).slice(0, 200)}`, href: '#/m/mcp/', series: [] };
    }
  }

  async function gather(userId: string, days: number): Promise<Business> {
    const r = businessRanges(days);
    const parts = await Promise.all([omzet(userId, r), ads(userId, r), bezoekers(userId, r), zoeken(userId, r), bank(userId, r)].map((p, i) =>
      p.catch((e: any) => ({ id: (['omzet', 'ads', 'bezoekers', 'zoeken', 'bank'] as const)[i], state: 'error' as const, note: String(e?.message || e).slice(0, 200), series: [] })),
    ));
    return { days, from: r.from, to: r.to, at: new Date().toISOString(), parts };
  }

  function get(userId: string, days: number, force: boolean): Promise<Business> | Business {
    const key = `${userId}:${days}`;
    const hit = cache.get(key);
    if (hit?.running) return hit.data && !force ? hit.data : hit.running;
    if (hit && !force && Date.now() - hit.at < REFRESH_MS) return hit.data;
    const running = gather(userId, days)
      .then((data) => {
        cache.set(key, { at: Date.now(), days, data });
        ctx.events.emit(userId, 'dashboard.business', { days, at: data.at });
        return data;
      })
      .catch((e) => {
        const old = cache.get(key);
        if (old) cache.set(key, { ...old, running: undefined });
        else cache.delete(key);
        throw e;
      });
    cache.set(key, { at: hit?.at || 0, days, data: hit?.data as Business, running });
    // A stale copy answers at once; the fresh one follows as an event.
    return hit?.data && !force ? hit.data : running;
  }

  // The same figures for the live voice ("hoe gaat het?") and other modules: the cached copy at once, else a fresh read.
  ctx.services.business = { get: (userId: string, days: number, force = false) => get(userId, days, force) };

  ctx.api.get(
    '/dashboard/business',
    ah(async (req) => {
      const u = user(req);
      const days = [7, 30, 90].includes(Number((req.query as any)?.days)) ? Number((req.query as any).days) : 30;
      return await get(u.id, days, (req.query as any)?.refresh === '1');
    }),
  );

  // The last 24 hours in Google (hourly), Google Ads per campaign, and one site in detail (28 nov 2026, the owner:
  // "ik kan niet de Search Console van de afgelopen 24 uur zien, en per site kan ik het niet zien").
  ctx.api.get(
    '/dashboard/search24',
    ah(async (req) => await getSearch24(user(req).id, (req.query as any)?.refresh === '1')),
  );
  ctx.api.get(
    '/dashboard/ads',
    ah(async (req) => {
      const days = [7, 30, 90].includes(Number((req.query as any)?.days)) ? Number((req.query as any).days) : 30;
      return await getAds(user(req).id, days, (req.query as any)?.refresh === '1');
    }),
  );
  ctx.api.get(
    '/dashboard/site',
    ah(async (req) => {
      const site = String((req.query as any)?.site || '').slice(0, 300);
      if (!site) throw bad('Kies een site');
      const days = [7, 30, 90].includes(Number((req.query as any)?.days)) ? Number((req.query as any).days) : 30;
      return await siteDetail(user(req).id, site, days);
    }),
  );

  // Kept fresh in the background for whoever looked at it, so the dashboard is current when it opens.
  const timer = setInterval(() => {
    for (const [key, v] of cache) {
      if (Date.now() - v.at < REFRESH_MS || v.running) continue;
      const [userId] = key.split(':');
      Promise.resolve(get(userId, v.days, true)).catch((e) => ctx.log.warn('[dashboard] cijfers niet ververst', String(e?.message || e).slice(0, 200)));
    }
  }, 60_000);
  timer.unref?.();
}
