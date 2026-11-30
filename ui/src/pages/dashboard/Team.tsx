import { useCallback, useEffect, useRef, useState } from 'react';
import { Users } from 'lucide-react';
import { api, on } from '../../lib/api';
import { useApp } from '../../lib/store';
import { t } from '../../lib/i18n';
import { BotAvatar } from '../../components/BotFace';
import { Card, SectionTitle, cx, listTime, timeAgo } from '../../components/ui';
import { useTeamView } from '../../modules/teams/scope';
import { OpenApp } from './parts';

/** What a run was started by, in the owner's words. */
const WHY: Record<string, string> = {
  user: 'jouw bericht',
  work: 'werk dat er lag',
  routine: 'een vaste taak',
  'team:delegate': 'een taak van een collega',
  'team:ask': 'een vraag van een collega',
  'team:followup': 'een antwoord dat terugkwam',
  'team:broadcast': 'een bericht aan het team',
  resume: 'hervat',
};

type Range = 'today' | 'week';
interface DoneItem {
  at: string;
  text: string;
  site?: string;
  threadId: string | null;
}
interface WorkItem {
  bot: string;
  task: string;
  status: 'busy' | 'done' | 'failed';
  threadId: string | null;
  at: string;
}
interface Activity {
  id: string;
  name: string;
  turns: number;
  failed: number;
  done: DoneItem[];
  gave: WorkItem[];
  got: WorkItem[];
  waiting: { text: string; href: string; at: string }[];
  tasks: { open: number; doing: number };
}

/** Per team and range: what is on screen stays between visits and is refreshed in the background. */
const cache = new Map<string, Activity[]>();
const REFRESH_MS = 60_000;

function useActivity(range: Range): Map<string, Activity> | null {
  const { activeId } = useTeamView();
  const key = `${activeId}|${range}`;
  const [, redraw] = useState(0);
  const busy = useRef(false);
  const refresh = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const r = await api.get<{ bots: Activity[] }>(`/dashboard/bots?range=${range}${activeId ? `&teamId=${encodeURIComponent(activeId)}` : ''}`);
      cache.set(key, Array.isArray(r.bots) ? r.bots : []);
    } catch {
      if (!cache.has(key)) cache.set(key, []);
    } finally {
      busy.current = false;
      redraw((n) => n + 1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => {
    void refresh();
    let soon: ReturnType<typeof setTimeout> | null = null;
    const later = () => {
      if (soon) clearTimeout(soon);
      soon = setTimeout(() => void refresh(), 3000);
    };
    const tick = () => document.visibilityState === 'visible' && void refresh();
    const timer = setInterval(tick, REFRESH_MS);
    window.addEventListener('focus', tick);
    const offs = [on('run.updated', (r: any) => ['done', 'error'].includes(r?.status) && later()), on('teamdata.changed', later), on('approval.created', later), on('approval.updated', later)];
    return () => {
      clearInterval(timer);
      if (soon) clearTimeout(soon);
      window.removeEventListener('focus', tick);
      offs.forEach((f) => f());
    };
  }, [refresh]);
  const list = cache.get(key);
  return list ? new Map(list.map((a) => [a.id, a])) : null;
}

const turns = (n: number) => t('{0, plural, one {# beurt} other {# beurten}}', n);
const STATE: Record<WorkItem['status'], string> = { busy: 'bezig', done: 'klaar', failed: 'lukte niet' };

/** A line that opens its conversation when there is one. */
function Item({ href, children, testid }: { href: string | null; children: React.ReactNode; testid?: string }) {
  const cls = 'block rounded-lg px-2 py-1 -mx-2 text-[13px] leading-5';
  return href ? (
    <a href={href} className={cx(cls, 'hover:bg-surface-2')} data-testid={testid}>
      {children}
    </a>
  ) : (
    <div className={cls} data-testid={testid}>
      {children}
    </div>
  );
}

function Part({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="space-y-0.5">
      <div className="text-xs font-medium text-muted">{t(title)}</div>
      {children}
    </div>
  );
}

/**
 * The team: per bot what it did today (or this week), who it gave work to and got work from, and what of it waits for
 * the owner; who is at work right now moves along live (the busy runs the app already knows).
 * `compact`: the card on the overview, one line per bot.
 */
export function TeamSection({ compact }: { compact?: boolean }) {
  const agents = useApp((s) => s.agents);
  const runs = useApp((s) => s.runs);
  const threads = useApp((s) => s.threads);
  const [range, setRange] = useState<Range>('today');
  const act = useActivity(compact ? 'today' : range);
  const title = (id: string) => (threads.find((x) => x.id === id)?.title || '').replace(/^↳\s*/, '').slice(0, 90);
  const bots = agents.filter((a) => !a.archived);
  if (!bots.length) return null;
  const busyOf = (id: string) => runs.filter((r) => r.agent_id === id && (r.status === 'running' || r.status === 'queued' || r.status === 'waiting'));
  const rows = bots
    .map((a) => ({ a, busy: busyOf(a.id), x: act?.get(a.id) }))
    .sort((p, q) => Number(q.busy.length > 0) - Number(p.busy.length > 0) || (q.x?.turns || 0) - (p.x?.turns || 0));

  if (compact) {
    const first = rows.slice(0, 6);
    return (
      <section className="space-y-2" data-testid="dashboard-team">
        <SectionTitle icon={Users} tone="violet" action={<OpenApp href="#/dashboard/team" />}>
          Team
        </SectionTitle>
        <Card className="p-0">
          <ul className="divide-y divide-line">
            {first.map(({ a, busy, x }) => {
              const now = busy[0];
              const did = x?.done[0];
              const line = now ? (
                <a href={`#/t/${now.thread_id}`} className="block truncate hover:text-fg hover:underline">
                  {now.status === 'waiting' ? t('wacht op jou') : t(WHY[now.trigger] || 'aan het werk')}
                  {title(now.thread_id) ? <span translate="no"> · {title(now.thread_id)}</span> : null}
                </a>
              ) : did ? (
                <a href={did.threadId ? `#/t/${did.threadId}` : `#/a/${a.id}`} className="block truncate hover:text-fg hover:underline" translate="no">
                  {did.text}
                </a>
              ) : (
                <span>{act ? t('Vandaag nog niets gedaan') : '…'}</span>
              );
              return (
                <li key={a.id} className="flex items-start gap-3 px-4 py-2.5" data-testid={busy.length ? 'dashboard-busy' : 'dashboard-bot'}>
                  <BotAvatar bot={a} size={28} mood={busy.length ? 'working' : 'idle'} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="truncate text-sm font-semibold" translate="no">
                        {a.name}
                      </span>
                      <span className="shrink-0 text-xs tabular-nums text-muted">
                        {x?.turns ? turns(x.turns) : ''}
                        {x?.waiting.length ? ` · ${t('{0} wacht op jou', x.waiting.length)}` : ''}
                      </span>
                    </div>
                    <div className="text-[13px] text-muted">{line}</div>
                  </div>
                </li>
              );
            })}
          </ul>
          {rows.length > first.length && (
            <div className="border-t border-line px-4 py-2 text-[13px] text-muted">
              <a href="#/dashboard/team" className="hover:text-fg hover:underline">
                {t('en nog {0}', rows.length - first.length)}
              </a>
            </div>
          )}
        </Card>
      </section>
    );
  }

  const active = rows.filter(({ busy, x }) => busy.length || (x && (x.turns || x.done.length || x.gave.length || x.got.length || x.waiting.length)));
  const quiet = rows.filter((r) => !active.includes(r));
  const total = rows.reduce((n, r) => n + (r.x?.turns || 0), 0);
  return (
    <section className="space-y-3" data-testid="dashboard-team">
      <SectionTitle
        icon={Users}
        tone="violet"
        action={
          <div className="inline-flex gap-1 rounded-xl border border-line bg-surface-2/80 p-1" role="group" aria-label={t('Periode')}>
            {(['today', 'week'] as Range[]).map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setRange(r)}
                aria-pressed={range === r}
                className={cx('rounded-lg px-3 py-1 text-[13px]', range === r ? 'bg-surface font-semibold text-fg shadow-[0_1px_2px_rgb(0_0_0/0.08)] ring-1 ring-line/80' : 'font-medium text-muted hover:text-fg')}
                data-testid={`dashboard-range-${r}`}
              >
                {r === 'today' ? t('Vandaag') : t('Deze week')}
              </button>
            ))}
          </div>
        }
      >
        Wat doen je bots
      </SectionTitle>
      {act && <p className="px-1 text-[13px] text-muted">{t('{0} in totaal', turns(total))}</p>}
      {!act ? (
        <Card className="p-4 text-sm text-muted">…</Card>
      ) : !active.length ? (
        <Card className="p-4 text-sm text-muted">{range === 'today' ? t('Vandaag heeft nog geen bot iets gedaan.') : t('Deze week heeft nog geen bot iets gedaan.')}</Card>
      ) : (
        <div className="grid items-start gap-3 lg:grid-cols-2">
          {active.map(({ a, busy, x }) => (
            <Card key={a.id} className="space-y-3 p-4" data-testid="dashboard-bot-card">
              <div className="flex items-center gap-3">
                <BotAvatar bot={a} size={32} mood={busy.length ? 'working' : 'idle'} />
                <a href={`#/a/${a.id}`} className="min-w-0 flex-1 truncate font-semibold hover:underline" translate="no">
                  {a.name}
                </a>
                <span className="shrink-0 text-xs tabular-nums text-muted">
                  {[x?.turns ? turns(x.turns) : '', x?.failed ? t('{0} mislukt', x.failed) : '', x?.tasks.open ? t('{0, plural, one {# taak open} other {# taken open}}', x.tasks.open) : ''].filter(Boolean).join(' · ')}
                </span>
              </div>
              {busy.length > 0 && (
                <Part title="Nu">
                  {busy.map((r) => (
                    <Item key={r.id} href={`#/t/${r.thread_id}`}>
                      {r.status === 'waiting' ? t('wacht op jou') : t(WHY[r.trigger] || 'aan het werk')}
                      {title(r.thread_id) ? <span translate="no"> · {title(r.thread_id)}</span> : null}
                      {r.started_at ? <span className="text-muted"> · {timeAgo(r.started_at)}</span> : null}
                    </Item>
                  ))}
                </Part>
              )}
              {!!x?.waiting.length && (
                <Part title="Wacht op jou">
                  {x.waiting.slice(0, 4).map((w, i) => (
                    <Item key={i} href={w.href} testid="dashboard-bot-waiting">
                      <span translate="no">{w.text}</span>
                    </Item>
                  ))}
                </Part>
              )}
              {!!x?.done.length && (
                <Part title="Gedaan">
                  {x.done.map((d, i) => (
                    <Item key={i} href={d.threadId ? `#/t/${d.threadId}` : null} testid="dashboard-bot-done">
                      <span className="me-1.5 text-muted">{listTime(d.at)}</span>
                      <span translate="no">{d.text}</span>
                      {d.site ? (
                        <span className="text-muted" translate="no">
                          {' '}
                          · {d.site}
                        </span>
                      ) : null}
                    </Item>
                  ))}
                </Part>
              )}
              {!!(x?.gave.length || x?.got.length) && (
                <Part title="Samenwerking">
                  {x!.gave.map((w, i) => (
                    <Item key={`g${i}`} href={w.threadId ? `#/t/${w.threadId}` : null}>
                      {t('Aan {0}:', w.bot)} <span translate="no">{w.task}</span>
                      <span className="text-muted"> · {t(STATE[w.status])}</span>
                    </Item>
                  ))}
                  {x!.got.map((w, i) => (
                    <Item key={`k${i}`} href={w.threadId ? `#/t/${w.threadId}` : null}>
                      {t('Van {0}:', w.bot)} <span translate="no">{w.task}</span>
                      <span className="text-muted"> · {t(STATE[w.status])}</span>
                    </Item>
                  ))}
                </Part>
              )}
            </Card>
          ))}
        </div>
      )}
      {act && quiet.length > 0 && (
        <p className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-1 text-[13px] text-muted" data-testid="dashboard-still">
          <span>{range === 'today' ? t('Vandaag niets gedaan:') : t('Deze week niets gedaan:')}</span>
          {quiet.map(({ a }) => (
            <a key={a.id} href={`#/a/${a.id}`} className="inline-flex items-center gap-1.5 hover:text-fg hover:underline" translate="no">
              <BotAvatar bot={a} size={18} />
              {a.name}
            </a>
          ))}
        </p>
      )}
    </section>
  );
}
