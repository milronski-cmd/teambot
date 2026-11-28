import type { Ctx } from '../../core/types.js';
import { now } from '../../core/db.js';
import type { ConnectionRow, ToolRow } from './db.js';
import type { McpManager } from './runtime.js';
import { label } from './runtime.js';
import { effectiveRisk, logCall } from './tools.js';
import { cleanError } from './util.js';

/**
 * The daily check of the owner's apps (25 Nov 2026, the owner: "dagelijkse koppelingscheck"). Every enabled app that
 * passed its test once is called again with the same read tool it was tested with. Unlike the test button this
 * approves nothing: a changed or new tool stays waiting for the owner. A failing app gets its error on the app card
 * and one notification per app (coalesced by ref), so an expired login is seen the same day, not when a bot needs it.
 */

export const CHECK_EVERY_MS = 24 * 3600_000;
/** First check this long after start: the app is up and logins are refreshed before anything is called. */
export const FIRST_CHECK_MS = 10 * 60_000;
/** No internet during a check: the apps are checked again this much later, at most OFFLINE_TRIES times. */
export const OFFLINE_RETRY_MS = 10 * 60_000;
export const OFFLINE_TRIES = 6;
const CALL_TIMEOUT_MS = 60_000;

/**
 * The computer had no internet, not the app a problem: a name that does not resolve, a connection that is refused or
 * times out. 28 Nov 2026: the internet was gone for a few minutes during the check, and five apps got a lasting
 * "werkt niet meer … log opnieuw in" although nothing was wrong with any of them.
 */
const OFFLINE = /ENOTFOUND|EAI_AGAIN|getaddrinfo|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENETDOWN|fetch failed|socket hang up|network (?:error|is unreachable)|could not resolve host|unable to connect|timed? ?out/i;
export const looksOffline = (error: string | undefined) => !!error && OFFLINE.test(error);

/** The warning about one app (coalesced per app), and the event that marks it read once the app works again. */
export const healthRef = (connId: string) => `mcp-health:${connId}`;
export function resolveHealthWarning(ctx: Ctx, userId: string, connId: string) {
  ctx.events.emit(userId, 'notification.resolved', { ref: healthRef(connId) });
}

export interface HealthResult {
  id: string;
  name: string;
  tool: string | null;
  ok: boolean;
  skipped?: string;
  error?: string;
  /** The check could not reach the internet: no warning, checked again soon (startDailyCheck). */
  offline?: boolean;
  ms: number;
}

/** A tool the check can call with nothing: no field it must fill in. */
const needsNothing = (t: ToolRow) => !(Array.isArray((t as any).input_schema?.required) && (t as any).input_schema.required.length);

/**
 * The read tool an app was last tested with, if it is still there, still read-only, and can be called without input.
 * The check calls it with nothing: a test of one file (GitHub get_file_contents, owner and repo) made the check fail
 * every day (28 Nov 2026). Then another read tool of the app that needs nothing, the one tested before if possible.
 */
export function sampleTool(ctx: Ctx, c: ConnectionRow): ToolRow | null {
  const name = (c as any).verify_result?.sample?.tool;
  if (!name) return null;
  const rows = ctx.store.find<ToolRow>('mcp_tools', { connection_id: c.id }).filter((t) => t.present && effectiveRisk(t) === 'read');
  const tested = rows.find((t) => t.name === String(name));
  if (tested && needsNothing(tested)) return tested;
  if (!tested) return null;
  const free = rows.filter(needsNothing);
  return free.find((t) => /^(get_me|whoami|list_accounts|.*_accounts|.*_sites|.*_domains|list_available_accounts_or_orgs)$/.test(t.name)) || free[0] || null;
}

export async function checkConnection(ctx: Ctx, mgr: McpManager, c: ConnectionRow): Promise<HealthResult> {
  const started = Date.now();
  const base = { id: c.id, name: label(c) };
  const tool = sampleTool(ctx, c);
  if (!tool) return { ...base, tool: null, ok: true, skipped: 'geen leestest bekend', ms: 0 };
  try {
    const res: any = await mgr.use(c, (cl) => cl.callTool({ name: tool.name, arguments: {} }, { timeout: Math.min(CALL_TIMEOUT_MS, (c.timeout_sec || 60) * 1000) }));
    const ms = Date.now() - started;
    const text = (res?.content || []).map((p: any) => (p?.type === 'text' ? p.text : '')).join(' ').slice(0, 300);
    const ok = !res?.isError;
    logCall(ctx, { userId: c.user_id, connId: c.id, kind: 'health', tool: tool.name, risk: 'read', summary: 'dagelijkse controle', ok, error: ok ? null : text, ms });
    return ok ? { ...base, tool: tool.name, ok, ms } : { ...base, tool: tool.name, ok, error: text || 'De app gaf een fout terug.', ms };
  } catch (e: any) {
    const ms = Date.now() - started;
    const error = cleanError(e);
    logCall(ctx, { userId: c.user_id, connId: c.id, kind: 'health', tool: tool.name, risk: 'read', summary: 'dagelijkse controle', ok: false, error, ms });
    return { ...base, tool: tool.name, ok: false, error, ms };
  }
}

/**
 * Check every enabled app (of one user, or of everyone) once; failures are written on the app and notified. An app
 * that works again gets its error and its warning cleared. `o.offlineFinal`: the last of the quick re-checks after a
 * check without internet, so an app that still cannot be reached is warned about after all.
 */
export async function checkAll(ctx: Ctx, mgr: McpManager, userId?: string, o: { only?: string[]; offlineFinal?: boolean } = {}): Promise<HealthResult[]> {
  const out: HealthResult[] = [];
  const rows = userId ? ctx.store.all<any>('SELECT id FROM mcp_connections WHERE enabled = 1 AND user_id = ?', userId) : ctx.store.all<any>('SELECT id FROM mcp_connections WHERE enabled = 1');
  const conns = rows
    .filter((r) => !o.only || o.only.includes(r.id))
    .map((r) => ctx.store.get<ConnectionRow>('mcp_connections', r.id))
    .filter(Boolean) as ConnectionRow[];
  for (const c of conns) {
    const r = await checkConnection(ctx, mgr, c);
    out.push(r);
    if (r.skipped) continue;
    const fresh = ctx.store.get<ConnectionRow>('mcp_connections', c.id);
    if (!fresh) continue;
    if (r.ok) {
      if (fresh.last_error) ctx.store.update('mcp_connections', c.id, { last_error: null, updated_at: now() });
      resolveHealthWarning(ctx, c.user_id, c.id);
      continue;
    }
    if (looksOffline(r.error) && !o.offlineFinal) {
      // No internet (or the app's server out of reach for a moment): no warning now; startDailyCheck checks again soon.
      r.offline = true;
      continue;
    }
    ctx.store.update('mcp_connections', c.id, { last_error: r.error, updated_at: now() });
    const offline = looksOffline(r.error);
    ctx.events.emit(c.user_id, 'notification', {
      title: `${r.name} werkt niet meer`,
      body: offline
        ? `${r.name} is al een uur niet te bereiken: ${r.error}. Controleer de internetverbinding van deze computer; werkt die, open dan Apps › ${r.name}.`
        : `De dagelijkse controle kreeg een fout: ${r.error}. Open Apps › ${r.name} en log zo nodig opnieuw in.`,
      link: '#/m/mcp/',
      kind: 'warning',
      important: true,
      ref: healthRef(c.id),
    });
  }
  ctx.log.info?.(`[mcp] daily check: ${out.filter((r) => r.ok && !r.skipped).length} ok, ${out.filter((r) => !r.ok && !r.offline).length} failing, ${out.filter((r) => r.offline).length} unreachable (checked again), ${out.filter((r) => r.skipped).length} skipped`);
  return out;
}

/** Starts the daily check; returns the stop function. */
export function startDailyCheck(ctx: Ctx, mgr: McpManager, o: { firstMs?: number; everyMs?: number; offlineMs?: number } = {}): () => void {
  let busy = false;
  let retry: ReturnType<typeof setTimeout> | null = null;
  // Apps that could not be reached in the last check, and how many quick re-checks they have had.
  let offline: { ids: string[]; tries: number } = { ids: [], tries: 0 };
  const run = async (only?: string[]) => {
    if (busy) return;
    busy = true;
    try {
      const final = !!only && offline.tries + 1 >= OFFLINE_TRIES;
      const results = await checkAll(ctx, mgr, undefined, { only, offlineFinal: final });
      const ids = results.filter((r) => r.offline).map((r) => r.id);
      offline = ids.length ? { ids, tries: only ? offline.tries + 1 : 0 } : { ids: [], tries: 0 };
      if (retry) clearTimeout(retry);
      retry = null;
      if (ids.length) {
        retry = setTimeout(() => void run(offline.ids), o.offlineMs ?? OFFLINE_RETRY_MS);
        retry.unref?.();
      }
    } catch (e) {
      ctx.log.error('[mcp] daily check failed', e);
    } finally {
      busy = false;
    }
  };
  const first = setTimeout(() => void run(), o.firstMs ?? FIRST_CHECK_MS);
  const every = setInterval(() => void run(), o.everyMs ?? CHECK_EVERY_MS);
  first.unref?.();
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
    if (retry) clearTimeout(retry);
  };
}
