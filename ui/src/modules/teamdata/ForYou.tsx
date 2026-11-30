import { useEffect, useState } from 'react';
import { api, on } from '../../lib/api';
import { useApp } from '../../lib/store';
import { BotAvatar } from '../../components/BotFace';
import { stripRefs } from '../../lib/preview';
import { navigate } from '../../lib/router';

/**
 * "Taken voor jou" in Wacht op jou (4.23.0, owner 30 Nov 2026: "alles wat op mij wacht moet bij wacht op jou komen,
 * echt alles"). Before, Wacht op jou only pointed at the task board ("11 taken wachten op jou"); now every task that
 * waits for the owner is here itself, with what it is about and why it waits, one click from the task.
 *  - a task on TeamBot's board that is the owner's own (owner = you) and not done;
 *  - a row of the team's task table with status wacht_op_eigenaar / wacht_op_… (not "wacht_op_controle": TeamBot's own
 *    check shows that one under "Te controleren") or kon_niet.
 * One shared list for the count (menu badge) and the section: loaded once, again on any task change and every 2 min.
 */
export interface ForYouTask {
  key: string;
  title: string;
  bot: string;
  agentId: string | null;
  status: string;
  why: string;
  detail: string;
  deadline: string;
  updated: string;
}

let list: ForYouTask[] = [];
let loaded = false;
let loading: Promise<void> | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((f) => f());

const WAIT = /^(wacht_op(?!_controle)|kon_niet)/i;
const STATUS_TEXT: Record<string, string> = { wacht_op_eigenaar: 'Wacht op jouw besluit of actie', kon_niet: 'Lukte de bot niet: jij moet kijken', todo: 'Taak voor jou' };

function plain(s: unknown, n = 600): string {
  return stripRefs(String(s ?? ''))
    .replace(/\s+\n/g, '\n')
    .trim()
    .slice(0, n);
}

async function load(): Promise<void> {
  if (loading) return loading;
  loading = (async () => {
    const [board, team] = await Promise.all([api.get<any[]>('/rooms/tasks').catch(() => []), api.get<any[]>('/teamdata/tasks').catch(() => [])]);
    const agents = useApp.getState().agents;
    const byName = (n: string) => agents.find((a) => a.name.toLowerCase() === String(n || '').trim().toLowerCase()) || null;
    const out: ForYouTask[] = [];
    for (const t of Array.isArray(board) ? board : []) {
      if (t.owner_type !== 'user' || t.status === 'done' || t.quality?.open) continue;
      const who = agents.find((a) => a.id === t.created_by_id) || byName(t.created_by_name);
      out.push({
        key: `b:${t.id}`,
        title: plain(t.title, 200),
        bot: String(t.created_by_name || who?.name || ''),
        agentId: who?.id || null,
        status: 'todo',
        why: STATUS_TEXT.todo,
        detail: plain([t.description, t.result ? `Stand: ${t.result}` : ''].filter(Boolean).join('\n\n')),
        deadline: String(t.deadline || ''),
        updated: String(t.updated_at || t.created_at || ''),
      });
    }
    for (const r of Array.isArray(team) ? team : []) {
      const st = String(r.status || '').trim();
      if (!WAIT.test(st)) continue;
      const who = byName(r.eigenaar);
      out.push({
        key: `t:${r.id}`,
        title: plain(r.titel ?? r.title, 200),
        bot: String(r.eigenaar || ''),
        agentId: who?.id || null,
        status: st,
        why: STATUS_TEXT[st.toLowerCase()] || st.replace(/_/g, ' '),
        detail: plain([r.beschrijving ?? r.omschrijving, r.resultaat ? `Stand: ${r.resultaat}` : ''].filter(Boolean).join('\n\n')),
        deadline: String(r.deadline || ''),
        updated: String(r.bijgewerkt || r.aangemaakt || ''),
      });
    }
    out.sort((a, b) => (a.deadline || '9999').localeCompare(b.deadline || '9999') || b.updated.localeCompare(a.updated));
    list = out;
    loaded = true;
    emit();
  })().finally(() => (loading = null));
  return loading;
}

let started = false;
function start() {
  if (started) return;
  started = true;
  void load();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const soon = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void load(), 800);
  };
  for (const ev of ['rooms.changed', 'rooms.task', 'quality.changed', 'teamdata.changed']) on(ev, soon);
  setInterval(() => void load(), 120_000);
}

export function useTasksForYou(): ForYouTask[] | null {
  const [, force] = useState(0);
  useEffect(() => {
    start();
    const f = () => force((n) => n + 1);
    subs.add(f);
    return () => void subs.delete(f);
  }, []);
  return loaded ? list : null;
}

export const useTasksForYouCount = () => useTasksForYou()?.length || 0;

function TaskRow({ t }: { t: ForYouTask }) {
  const [open, setOpen] = useState(false);
  const agents = useApp((s) => s.agents);
  const bot =
    (t.agentId ? agents.find((a) => a.id === t.agentId) : null) ||
    (t.bot ? agents.find((a) => a.name.toLowerCase() === t.bot.trim().toLowerCase()) : null);
  return (
    <li className="py-3">
      <div className="flex items-start gap-3">
        {bot ? <BotAvatar bot={bot} size={26} /> : <span className="h-[26px] w-[26px] shrink-0" aria-hidden />}
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold leading-snug [overflow-wrap:anywhere]" translate="no">
            {t.title}
          </div>
          <div className="mt-0.5 flex flex-wrap items-baseline gap-x-3 text-xs text-muted">
            <span>{[t.bot, t.why, t.deadline ? `deadline ${t.deadline}` : ''].filter(Boolean).join(' · ')}</span>
            {t.detail && (
              <button type="button" className="font-medium text-fg/80 underline-offset-2 hover:text-fg hover:underline" onClick={() => setOpen(!open)} aria-expanded={open}>
                {open ? 'Minder' : 'Meer info'}
              </button>
            )}
            <button type="button" className="font-medium text-fg/80 underline-offset-2 hover:text-fg hover:underline" onClick={() => navigate(`/tasks?open=${encodeURIComponent(t.key)}`)}>
              Open taak
            </button>
          </div>
          {open && t.detail && (
            <p className="mt-2 whitespace-pre-wrap text-[13.5px] leading-relaxed text-muted [overflow-wrap:anywhere]" translate="no">
              {t.detail}
            </p>
          )}
        </div>
      </div>
    </li>
  );
}

/** Section in Wacht op jou: every task that waits for the owner, in full. */
export function TasksForYou() {
  const tasks = useTasksForYou();
  if (!tasks?.length) return null;
  return (
    <section aria-labelledby="inbox-tasks" className="space-y-2">
      <div className="pt-2">
        <h2 id="inbox-tasks" className="text-[15px] font-semibold tracking-tight">
          Taken voor jou <span className="font-normal tabular-nums text-muted">{tasks.length}</span>
        </h2>
        <p className="text-sm text-muted">Dit kan alleen jij: een besluit, inloggen of iets nakijken.</p>
      </div>
      <ul className="divide-y divide-line rounded-card border border-line bg-surface px-4">
        {tasks.map((t) => (
          <TaskRow key={t.key} t={t} />
        ))}
      </ul>
    </section>
  );
}
