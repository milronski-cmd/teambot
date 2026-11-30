import type { Agent, Ctx } from '../../core/types.js';
import { ah, str, user } from '../../core/http.js';

/**
 * "Wat doen je bots" on the dashboard's Team part (4.26): per bot, for today or this week, how many turns it took, the
 * last things it did in plain words (the team database's logboek first, else the end of its own answers), who it gave
 * work to and got work from, and what of it waits for the owner. Read only, from what TeamBot already keeps: runs,
 * messages, room_delegations, room_tasks, approvals, held channel replies, and per team the logboek and beslissingen.
 */

export interface DoneItem {
  at: string;
  text: string;
  site?: string;
  threadId: string | null;
  kind: 'log' | 'run';
}
export interface WorkItem {
  /** The other bot's name. */
  bot: string;
  task: string;
  status: 'busy' | 'done' | 'failed';
  threadId: string | null;
  at: string;
}
export interface WaitItem {
  text: string;
  href: string;
  at: string;
}
export interface BotActivity {
  id: string;
  name: string;
  turns: number;
  failed: number;
  done: DoneItem[];
  gave: WorkItem[];
  got: WorkItem[];
  waiting: WaitItem[];
  tasks: { open: number; doing: number };
}

const DONE_MAX = 6;
const WORK_MAX = 5;
/** A logboek line belongs to the run of that bot that was going on then (a minute of slack after the run ended). */
const SLACK_MS = 120_000;

const pad = (n: number) => String(n).padStart(2, '0');
/** "2026-11-30 00:00:00", local time, as the team database writes it. */
const localStamp = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
const fromLocal = (s: string) => {
  const d = new Date(String(s || '').replace(' ', 'T'));
  return Number.isFinite(d.getTime()) ? d.toISOString() : '';
};

/** Start of today, or of this week (Monday), in the server's local time. */
export function sinceOf(range: 'today' | 'week', at = new Date()): Date {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  if (range === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d;
}

/** The first sentence of a bot's answer, without markdown, or '' when it says nothing (a routine with no news). */
export function gist(text: string, max = 180): string {
  if (/^\s*(ROUTINE_NO_UPDATE|NO_REPLY)\b/.test(String(text || ''))) return '';
  let s = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*#+\s*/gm, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`>|]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  const end = s.search(/[.!?](\s|$)/);
  if (end > 20) s = s.slice(0, end + 1);
  return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s;
}

/** A task as it was given ("Taak van X voor jou op het takenbord: “…”" → "…"), one line. */
const taskLine = (t: string) => {
  const s = String(t || '').replace(/\s+/g, ' ').trim();
  const q = /“([^”]{4,})”/.exec(s)?.[1];
  const one = q && /^Taak\b/.test(s) ? q : s;
  return one.length > 140 ? `${one.slice(0, 139).trimEnd()}…` : one;
};

const norm = (s: string) => String(s || '').trim().toLowerCase();

export function activityRoutes(ctx: Ctx) {
  ctx.api.get(
    '/dashboard/bots',
    ah(async (req) => {
      const u = user(req);
      const range = req.query.range === 'week' ? 'week' : 'today';
      const teamId = str(req.query.teamId || '', 80);
      return botActivity(ctx, u.id, range, teamId);
    }),
  );
}

export async function botActivity(ctx: Ctx, userId: string, range: 'today' | 'week', teamId = '') {
  const since = sinceOf(range);
  const sinceIso = since.toISOString();
  const teams = ctx.services.teams;
  const teamOf = (agentId: string): string | null => {
    try {
      return teams?.teamOf?.(agentId) ?? null;
    } catch {
      return null;
    }
  };
  const agents: Agent[] = ctx.store.agents(userId).filter((a) => !teamId || teamOf(a.id) === teamId);
  const ids = new Set(agents.map((a) => a.id));
  const byId = new Map(agents.map((a) => [a.id, a]));
  const nameOf = (id: string) => byId.get(id)?.name || ctx.store.agent(id)?.name || '';
  const out = new Map<string, BotActivity>(agents.map((a) => [a.id, { id: a.id, name: a.name, turns: 0, failed: 0, done: [], gave: [], got: [], waiting: [], tasks: { open: 0, doing: 0 } }]));

  // ---- turns
  const runs = ctx.store.all<any>(
    "SELECT r.id, r.agent_id, r.thread_id, r.trigger, r.status, r.created_at, r.finished_at, t.title FROM runs r LEFT JOIN threads t ON t.id = r.thread_id WHERE r.user_id = ? AND r.created_at >= ? AND r.status NOT IN ('queued','cancelled') ORDER BY r.created_at DESC",
    userId,
    sinceIso,
  );
  const runsOf = new Map<string, any[]>();
  for (const r of runs) {
    const b = out.get(r.agent_id);
    if (!b) continue;
    b.turns++;
    if (r.status === 'error') b.failed++;
    runsOf.set(r.agent_id, [...(runsOf.get(r.agent_id) || []), r]);
  }
  /** The conversation a bot was working in at a moment (for a logboek line), or its last one before it. */
  const threadAt = (agentId: string, iso: string): string | null => {
    const t = Date.parse(iso);
    const list = runsOf.get(agentId) || [];
    const hit = list.find((r) => Date.parse(r.created_at) <= t + 5000 && (!r.finished_at || Date.parse(r.finished_at) + SLACK_MS >= t));
    return hit?.thread_id || list.find((r) => Date.parse(r.created_at) <= t)?.thread_id || null;
  };

  // ---- what it did: the logboek of every team database in view
  const td = ctx.services.teamdata;
  const logged = new Set<string>();
  const openDecisions: { name: string; text: string; at: string }[] = [];
  if (td?.teamKeys && td?.rows) {
    let keys: string[] = [];
    try {
      keys = teamId ? [teamId] : td.teamKeys(userId);
    } catch {
      keys = [];
    }
    for (const tk of keys) {
      const local = new Map<string, string>();
      for (const a of agents) if (!tk || teamOf(a.id) === tk || !local.has(norm(a.name))) local.set(norm(a.name), a.id);
      try {
        const rows = await td.rows(userId, 'SELECT agent, site, wat, tijd FROM logboek WHERE tijd >= ? ORDER BY id DESC LIMIT 400', [localStamp(since)], true, tk || null);
        for (const r of rows) {
          const id = local.get(norm(r.agent));
          const b = id ? out.get(id) : null;
          if (!b) continue;
          logged.add(b.id);
          if (b.done.length >= DONE_MAX) continue;
          const at = fromLocal(r.tijd);
          const wat = String(r.wat || '').replace(/\s+/g, ' ').trim();
          if (!wat) continue;
          b.done.push({ at, text: wat.length > 220 ? `${wat.slice(0, 219).trimEnd()}…` : wat, ...(r.site ? { site: String(r.site).slice(0, 80) } : {}), threadId: at ? threadAt(b.id, at) : null, kind: 'log' });
        }
        const dec = await td.rows(userId, "SELECT vraag, gevraagd_door, aangemaakt FROM beslissingen WHERE status = 'open' ORDER BY id DESC LIMIT 100", [], true, tk || null);
        for (const d of dec) openDecisions.push({ name: norm(d.gevraagd_door), text: String(d.vraag || ''), at: fromLocal(d.aangemaakt) });
      } catch {
        /* a team database that cannot be read now: the turns still count */
      }
    }
  }

  // ---- a bot without logboek lines: the gist of its own last answers
  for (const b of out.values()) {
    if (logged.has(b.id)) continue;
    for (const r of runsOf.get(b.id) || []) {
      if (b.done.length >= 3) break;
      if (r.status !== 'done') continue;
      const m = ctx.store.one<any>("SELECT content FROM messages WHERE run_id = ? AND role = 'assistant' AND deleted = 0 AND content != '' ORDER BY seq DESC LIMIT 1", r.id);
      const text = gist(m?.content || '');
      if (text) b.done.push({ at: r.finished_at || r.created_at, text, threadId: r.thread_id, kind: 'run' });
    }
  }

  // ---- work between bots
  for (const d of ctx.store.all<any>('SELECT from_agent_id, to_agent_id, task, status, thread_id, created_at FROM room_delegations WHERE user_id = ? AND created_at >= ? ORDER BY created_at DESC', userId, sinceIso)) {
    const status: WorkItem['status'] = d.status === 'done' ? 'done' : d.status === 'error' || d.status === 'cancelled' ? 'failed' : 'busy';
    const base = { task: taskLine(d.task), status, threadId: d.thread_id || null, at: d.created_at };
    const from = out.get(d.from_agent_id);
    const to = out.get(d.to_agent_id);
    if (from && from.gave.length < WORK_MAX) from.gave.push({ ...base, bot: nameOf(d.to_agent_id) });
    if (to && to.got.length < WORK_MAX) to.got.push({ ...base, bot: nameOf(d.from_agent_id) });
  }

  // ---- what waits for the owner
  for (const a of ctx.store.all<any>("SELECT agent_id, thread_id, summary, created_at FROM approvals WHERE user_id = ? AND status = 'pending' ORDER BY created_at DESC", userId)) {
    const b = out.get(a.agent_id);
    if (b) b.waiting.push({ text: String(a.summary || 'Wil iets doen en vraagt jouw toestemming'), href: a.thread_id ? `#/t/${a.thread_id}` : '#/inbox', at: a.created_at });
  }
  try {
    for (const h of ctx.store.all<any>("SELECT agent_id, thread_id, created_at FROM channel_outbox WHERE user_id = ? AND status IN ('held','sending') ORDER BY created_at DESC", userId)) {
      const b = out.get(h.agent_id);
      if (b) b.waiting.push({ text: 'Een antwoord aan een klant wacht op jouw goedkeuring', href: '#/inbox', at: h.created_at });
    }
  } catch {
    /* no channels module */
  }
  for (const d of openDecisions) {
    const b = [...out.values()].find((x) => norm(x.name) === d.name);
    if (b) b.waiting.push({ text: d.text.length > 160 ? `${d.text.slice(0, 159).trimEnd()}…` : d.text, href: '#/inbox', at: d.at });
  }

  // ---- the board
  try {
    for (const t of ctx.store.all<any>("SELECT owner_id, status, COUNT(*) AS n FROM room_tasks WHERE user_id = ? AND owner_type = 'agent' AND status != 'done' GROUP BY owner_id, status", userId)) {
      const b = out.get(t.owner_id);
      if (!b) continue;
      b.tasks.open += Number(t.n) || 0;
      if (t.status === 'doing') b.tasks.doing += Number(t.n) || 0;
    }
  } catch {
    /* no board */
  }

  const bots = [...out.values()].filter((b) => ids.has(b.id));
  for (const b of bots) b.done.sort((x, y) => (x.at < y.at ? 1 : -1));
  return { range, since: sinceIso, bots };
}
