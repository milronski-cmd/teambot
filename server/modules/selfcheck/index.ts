import fs from 'node:fs';
import path from 'node:path';
import type { Ctx, Module } from '../../core/types.js';
import { ah, requireRole } from '../../core/http.js';

/**
 * De zelfcheck: once a week TeamBot looks itself, without a model and without cost, at what keeps the team working on
 * its own, and tells the owner only what needs his eye (28 Nov 2026, the owner: bots must work on their own; a weekly
 * check without AI was part of the plan). Every check reads TeamBot's own data: nothing is sent anywhere.
 *  - apps that gave an error the last time they were used or checked;
 *  - routines that failed their last run, or that TeamBot paused;
 *  - engines (Claude Code, Antigravity …) whose own check after an update failed;
 *  - bots whose AI is gone or switched off;
 *  - specialists that want to learn but have nothing to learn from;
 *  - a paired phone that gets no notifications while the app is closed;
 *  - skills and approvals that have waited for the owner for more than two days.
 *  GET  /api/selfcheck       the last result (and when it ran)
 *  POST /api/selfcheck/run   look now (and notify when something needs attention)
 */

export interface SelfCheckItem {
  key: string;
  title: string;
  detail?: string;
  link?: string;
}
export interface SelfCheckResult {
  at: string;
  items: SelfCheckItem[];
}

const LAST = 'selfcheck.last';
const WEEK_MS = 7 * 86_400_000;
const WAIT_MS = 2 * 86_400_000;

const clip = (s: unknown, n = 160) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

export function selfCheck(ctx: Ctx, userId: string, now = Date.now()): SelfCheckResult {
  const items: SelfCheckItem[] = [];
  const safe = (fn: () => void) => {
    try {
      fn();
    } catch {
      /* a part that is not installed (a module, a table) is not a finding */
    }
  };
  const before = new Date(now - WAIT_MS).toISOString();

  safe(() => {
    for (const c of ctx.store.all<any>('SELECT name, label, last_error FROM mcp_connections WHERE user_id = ? AND enabled = 1 AND last_error IS NOT NULL ORDER BY name', userId))
      items.push({ key: `app:${c.name}:${c.label}`, title: `App ${c.label ? `${c.name} (${c.label})` : c.name} gaf een fout`, detail: clip(c.last_error), link: '#/m/mcp/' });
  });
  safe(() => {
    for (const r of ctx.store.all<any>("SELECT id, name, status, paused_reason, last_status, last_summary FROM routines WHERE user_id = ? AND ((status = 'paused' AND paused_reason IS NOT NULL AND paused_reason != '') OR (status = 'active' AND last_status IN ('error','no_result'))) ORDER BY name", userId)) {
      const paused = r.status === 'paused';
      items.push({ key: `routine:${r.id}`, title: paused ? `Routine “${r.name}” staat op pauze` : `Routine “${r.name}” ging de laatste keer mis`, detail: clip(paused ? r.paused_reason : r.last_summary), link: `#/m/routines/r/${r.id}` });
    }
  });
  safe(() => {
    const file = path.join(ctx.config.dataDir, 'cli-agents', 'engine-versions.json');
    if (!fs.existsSync(file)) return;
    const engines = JSON.parse(fs.readFileSync(file, 'utf8'))?.engines || {};
    for (const [id, r] of Object.entries<any>(engines)) {
      const c = r?.check;
      if (c && c.ok === false && c.version === r.version && r.accepted !== r.version) items.push({ key: `engine:${id}`, title: `${id} ${r.version} werkt niet goed met TeamBot`, detail: clip((c.steps || []).filter((s: any) => !s.ok && !s.optional).map((s: any) => `${s.label}: ${s.detail || 'mislukt'}`).join('; ')), link: '#/settings/cli-agents-cli' });
    }
  });
  safe(() => {
    for (const a of ctx.store.all<any>('SELECT id, name, provider_id FROM agents WHERE user_id = ? AND archived = 0 AND provider_id IS NOT NULL ORDER BY name', userId)) {
      let cfg: any = null;
      try {
        cfg = ctx.providers.config(a.provider_id);
      } catch {
        cfg = null;
      }
      if (!cfg) items.push({ key: `bot:${a.id}`, title: `${a.name} heeft geen AI meer`, detail: 'De AI waar deze bot op draaide bestaat niet meer. Kies een andere bij de bot.', link: `#/agents/${a.id}` });
      else if (cfg.enabled === false) items.push({ key: `bot:${a.id}`, title: `De AI van ${a.name} staat uit`, detail: `${cfg.name} staat uit; de bot werkt alleen nog op zijn reserve-engines.`, link: `#/agents/${a.id}` });
    }
  });
  safe(() => {
    const svc = ctx.services.specialists?.svc;
    if (!svc?.canLearn) return;
    for (const p of ctx.store.all<any>('SELECT * FROM specialist_profiles WHERE user_id = ? AND enabled = 1 AND learn_on = 1', userId)) {
      const row = ctx.store.decode<any>('specialist_profiles', p);
      const a = ctx.store.agent(row.agent_id);
      if (a && !a.archived && !svc.canLearn(row)) items.push({ key: `learn:${a.id}`, title: `${a.name} wil leren maar heeft niets om van te leren`, detail: 'Geef hem een bron, of laat hem leren van je eigen gesprekken, producten of verkoop (Specialisme bij de bot).', link: `#/m/specialists/${a.id}` });
    }
  });
  safe(() => {
    const phones = ctx.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM mobile_devices WHERE user_id = ? AND revoked_at IS NULL AND platform IN ('ios','android')", userId)?.n || 0;
    if (!phones) return;
    const m = ctx.services.mobile?.instance;
    const apns = !!m?.apns?.configured?.();
    const subs = ctx.store.one<{ n: number }>('SELECT COUNT(*) AS n FROM mobile_push_subs WHERE user_id = ?', userId)?.n || 0;
    if (!apns && !subs) items.push({ key: 'push', title: 'Je telefoon krijgt geen meldingen als de app dicht is', detail: 'Een bot die je iets vraagt, wacht tot je kijkt. Zet meldingen aan bij Instellingen, onder Telefoon.', link: '#/settings/mobile-telefoon' });
  });
  safe(() => {
    const n = ctx.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM skills WHERE user_id = ? AND status = 'draft' AND updated_at < ?", userId, before)?.n || 0;
    if (n) items.push({ key: 'skills', title: n === 1 ? 'Een skill van een bot wacht al dagen op jou' : `${n} skills van bots wachten al dagen op jou`, link: '#/inbox' });
  });
  safe(() => {
    const n = ctx.store.one<{ n: number }>("SELECT COUNT(*) AS n FROM approvals WHERE user_id = ? AND status = 'pending' AND created_at < ?", userId, before)?.n || 0;
    if (n) items.push({ key: 'approvals', title: n === 1 ? 'Een vraag van een bot wacht al meer dan twee dagen' : `${n} vragen van bots wachten al meer dan twee dagen`, link: '#/inbox' });
  });
  return { at: new Date(now).toISOString(), items };
}

/** Look, keep the result, and tell the owner what needs his eye (nothing when all is well). */
export function runSelfCheck(ctx: Ctx, userId: string, o: { notify?: boolean } = {}): SelfCheckResult {
  const r = selfCheck(ctx, userId);
  ctx.store.setSetting(userId, LAST, r);
  if (o.notify !== false && r.items.length) {
    const n = r.items.length;
    ctx.events.emit(userId, 'notification', {
      title: n === 1 ? 'Zelfcheck: 1 punt om naar te kijken' : `Zelfcheck: ${n} punten om naar te kijken`,
      body: r.items.slice(0, 8).map((i) => `• ${i.title}${i.detail ? ` (${clip(i.detail, 90)})` : ''}`).join('\n') + (n > 8 ? `\n… en nog ${n - 8}` : ''),
      link: r.items[0].link || '#/',
      kind: 'system',
      ref: 'selfcheck',
    });
  }
  return r;
}

const timers = new WeakMap<Ctx, NodeJS.Timeout[]>();

const mod: Module = {
  id: 'selfcheck',
  label: 'Zelfcheck',
  init(ctx) {
    ctx.api.get(
      '/selfcheck',
      ah(async (req) => {
        const u = requireRole(req, 'admin');
        return { last: ctx.store.getSetting<SelfCheckResult | null>(u.id, LAST, null), now: selfCheck(ctx, u.id) };
      }),
    );
    ctx.api.post(
      '/selfcheck/run',
      ah(async (req) => {
        const u = requireRole(req, 'admin');
        return runSelfCheck(ctx, u.id, { notify: req.body?.notify !== false });
      }),
    );
  },
  start(ctx) {
    if (process.env.NODE_TEST_CONTEXT) return;
    // Once a week, in the morning: looked at every hour, run when the last one is a week old (the first a quarter of an
    // hour after the first start, so a fresh install says at once what is missing).
    const tick = () => {
      try {
        const owner = ctx.auth.owner();
        if (!owner) return;
        const last = ctx.store.getSetting<SelfCheckResult | null>(owner.id, LAST, null);
        const hour = new Date().getHours();
        if (last && Date.now() - Date.parse(last.at) < WEEK_MS) return;
        if (last && (hour < 8 || hour > 20)) return;
        runSelfCheck(ctx, owner.id);
      } catch (e) {
        ctx.log.warn('[selfcheck] mislukt', String(e));
      }
    };
    const first = setTimeout(tick, 15 * 60_000);
    const every = setInterval(tick, 3_600_000);
    first.unref?.();
    every.unref?.();
    timers.set(ctx, [first, every]);
  },
  stop(ctx) {
    for (const t of timers.get(ctx) || []) {
      clearTimeout(t);
      clearInterval(t);
    }
    timers.delete(ctx);
  },
};

export default mod;
