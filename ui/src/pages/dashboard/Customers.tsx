import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowLeft, Mail as MailIcon, MessageCircle, MessageSquare, type LucideIcon } from 'lucide-react';
import { api, on } from '../../lib/api';
import { t } from '../../lib/i18n';
import { navigate } from '../../lib/router';
import { useTeamView } from '../../modules/teams/scope';
import { Button, Card, SectionTitle, cx, dayLabel, listTime } from '../../components/ui';
import { OpenApp } from './parts';

type Status = 'answered' | 'waiting' | 'owner';
type Who = 'customer' | 'bot' | 'owner';

interface CustomerRow {
  key: string;
  name: string;
  channels: { adapter: string; label: string }[];
  last: { text: string; who: Who; at: string; name: string } | null;
  status: Status;
  bots: string[];
  threadId: string | null;
  team: string;
}
interface CustomerList {
  connected: boolean;
  customers: CustomerRow[];
}
interface Line {
  id: string;
  at: string;
  who: Who;
  name: string;
  adapter: string;
  channel: string;
  text: string;
  threadId: string;
  state?: 'held' | 'handoff' | 'rejected' | 'failed' | 'blocked';
}
interface Detail {
  key: string;
  name: string;
  status: Status;
  conversations: { threadId: string; adapter: string; channel: string; bot: string; handedOff: boolean; paused: boolean }[];
  lines: Line[];
}

/** What is on screen stays between visits (per team); a visit refreshes it in the background, never blank. */
const lists = new Map<string, CustomerList>();
const fulls = new Map<string, Detail>();
const REFRESH_MS = 60_000;

/** The channel's mark: a speech bubble for chat apps, an envelope for mail. */
export function channelIcon(adapter: string): LucideIcon {
  if (adapter === 'email' || adapter === 'mailbox') return MailIcon;
  if (/whatsapp|telegram|sms|signal/.test(adapter)) return MessageCircle;
  return MessageSquare;
}

const STATUS: Record<Status, string> = { answered: 'beantwoord', waiting: 'wacht op antwoord', owner: 'bij jou' };
const NOT_SENT: Record<NonNullable<Line['state']>, string> = {
  held: 'niet verstuurd: wacht op jouw goedkeuring',
  handoff: 'niet verstuurd: doorgezet naar jou',
  rejected: 'niet verstuurd: jij hield het tegen',
  failed: 'versturen mislukt',
  blocked: 'niet verstuurd',
};

function StatusText({ s }: { s: Status }) {
  return (
    <span className={cx('inline-flex shrink-0 items-center gap-1.5 text-xs', s === 'answered' ? 'text-muted' : 'font-medium text-fg')} data-testid="customer-status">
      {s !== 'answered' && <span className={cx('size-1.5 rounded-full', s === 'owner' ? 'bg-warn-strong' : 'bg-fg/50')} aria-hidden />}
      {t(STATUS[s])}
    </span>
  );
}

function Channels({ list }: { list: { adapter: string; label: string }[] }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-muted">
      {list.map((c) => {
        const Icon = channelIcon(c.adapter);
        return <Icon key={c.adapter} className="h-3.5 w-3.5" aria-label={c.label} />;
      })}
    </span>
  );
}

/** Keeps one list fresh: on a visit, every minute, when the window comes back, and when a customer writes. */
function useCustomerList(teamId: string): CustomerList | undefined {
  const [, redraw] = useState(0);
  const busy = useRef(false);
  const refresh = useCallback(async () => {
    if (busy.current) return;
    busy.current = true;
    try {
      const r = await api.get<CustomerList>(`/customers${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ''}`);
      lists.set(teamId, { connected: !!r.connected, customers: Array.isArray(r.customers) ? r.customers : [] });
    } catch {
      if (!lists.has(teamId)) lists.set(teamId, { connected: false, customers: [] });
    } finally {
      busy.current = false;
      redraw((n) => n + 1);
    }
  }, [teamId]);
  useEffect(() => {
    void refresh();
    let soon: ReturnType<typeof setTimeout> | null = null;
    const later = () => {
      if (soon) clearTimeout(soon);
      soon = setTimeout(() => void refresh(), 800);
    };
    const tick = () => document.visibilityState === 'visible' && void refresh();
    const timer = setInterval(tick, REFRESH_MS);
    window.addEventListener('focus', tick);
    const offs = [
      on('channels.outbox', later),
      on('channels.conversation', later),
      on('message.created', (m: any) => (m?.author_type === 'external' || m?.parts?.channel || m?.parts?.channelDelivery) && later()),
    ];
    return () => {
      clearInterval(timer);
      if (soon) clearTimeout(soon);
      window.removeEventListener('focus', tick);
      offs.forEach((f) => f());
    };
  }, [refresh]);
  return lists.get(teamId);
}

const who = (r: CustomerRow) => (r.last?.who === 'owner' ? t('Jij: ') : r.last?.who === 'bot' ? `${r.last.name || r.bots[0] || t('Bot')}: ` : '');

function Row({ r, team }: { r: CustomerRow; team?: boolean }) {
  return (
    <li>
      <a href={`#/dashboard/klanten/${encodeURIComponent(r.key)}`} className="flex w-full items-start gap-3 px-4 py-2.5 hover:bg-surface-2" data-testid="customer-row">
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline justify-between gap-2">
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate text-sm font-medium" translate="no">
                {r.name}
              </span>
              <Channels list={r.channels} />
            </span>
            <span className="shrink-0 text-xs text-muted">{r.last ? listTime(r.last.at) : ''}</span>
          </span>
          <span className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 truncate text-[13px] text-muted">
              {who(r)}
              <span translate="no">{r.last?.text || ''}</span>
            </span>
            <StatusText s={r.status} />
          </span>
          {team && r.team ? <span className="block truncate text-xs text-muted" translate="no">{r.team}</span> : null}
        </span>
      </a>
    </li>
  );
}

/**
 * Klanten: every customer who writes in through a channel (WhatsApp, mail …), one entry per customer across his
 * channels, newest first, with whether he is answered, waits, or waits for the owner. Opening one shows the whole
 * conversation across channels, who wrote what, and the way into the conversation to answer him yourself.
 * `compact`: the card on the overview, only once a channel is connected (`quiet`).
 */
export function CustomersSection({ compact, quiet, open }: { compact?: boolean; quiet?: boolean; open?: string }) {
  const { activeId, multi } = useTeamView();
  const list = useCustomerList(activeId);
  if (open && !compact) return <CustomerDetail k={open} teamId={activeId} />;
  if (quiet && (!list || !list.connected)) return null;
  const rows = list?.customers || [];
  const waiting = rows.filter((r) => r.status === 'waiting').length;
  const mine = rows.filter((r) => r.status === 'owner').length;
  const summary = [waiting ? t('{0} wacht op antwoord', waiting) : '', mine ? t('{0} bij jou', mine) : ''].filter(Boolean).join(' · ');
  return (
    <section className="space-y-2" data-testid="dashboard-customers">
      <SectionTitle icon={MessageCircle} tone="blue" action={compact ? <OpenApp href="#/dashboard/klanten" /> : summary ? <span className="text-[13px] text-muted">{summary}</span> : undefined}>
        Klanten
      </SectionTitle>
      <Card className="p-0">
        {!list ? (
          <div className="p-4 text-sm text-muted">…</div>
        ) : !list.connected ? (
          <div className="flex flex-wrap items-center justify-between gap-3 p-4 text-sm" data-testid="customers-none">
            <span className="min-w-0 flex-1 basis-56 text-muted">{t('Nog geen kanaal gekoppeld. Koppel WhatsApp of je mail en je ziet hier al je klanten.')}</span>
            <Button size="sm" onClick={() => navigate('/m/channels')}>
              Naar Kanalen
            </Button>
          </div>
        ) : !rows.length ? (
          <div className="p-4 text-sm text-muted">{t('Nog geen klantgesprekken.')}</div>
        ) : (
          <>
            {compact && <Tally rows={rows} />}
          <ul className="divide-y divide-line" data-testid="customers-list">
            {(compact ? rows.slice(0, 4) : rows).map((r) => (
              <Row key={r.key} r={r} team={!compact && multi} />
            ))}
          </ul>
          </>
        )}
      </Card>
    </section>
  );
}

/**
 * The card on the overview at a glance (1 Dec 2026): of the customers who wrote this week, how many the bots
 * answered themselves, how many still wait for an answer and how many are with the owner. So he sees whether the
 * customer service works without opening every conversation.
 */
function Tally({ rows }: { rows: CustomerRow[] }) {
  const since = Date.now() - 7 * 24 * 3_600_000;
  const week = rows.filter((r) => r.last && Date.parse(r.last.at) >= since);
  if (!week.length) return null;
  const byBots = week.filter((r) => r.status === 'answered' && r.last?.who === 'bot').length;
  const byYou = week.filter((r) => r.status === 'answered' && r.last?.who === 'owner').length;
  const waiting = week.filter((r) => r.status === 'waiting').length;
  const mine = week.filter((r) => r.status === 'owner').length;
  const parts: { n: number; label: string; tone?: 'warn' }[] = [
    { n: byBots, label: t('door je bots beantwoord') },
    ...(byYou ? [{ n: byYou, label: t('door jou beantwoord') }] : []),
    { n: waiting, label: t('wacht op antwoord'), tone: waiting ? ('warn' as const) : undefined },
    { n: mine, label: t('bij jou'), tone: mine ? ('warn' as const) : undefined },
  ];
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 border-b border-line px-4 py-2.5 text-[13px]" data-testid="customers-tally">
      <span className="text-muted">{t('Deze week')}</span>
      {parts.map((p) => (
        <span key={p.label} className="text-muted">
          <span className={cx('font-semibold tabular-nums', p.tone === 'warn' ? 'text-warn-strong' : 'text-fg')}>{p.n}</span> {p.label}
        </span>
      ))}
    </div>
  );
}

/** One customer: every message across his channels, oldest first, each with its channel and who wrote it. */
function CustomerDetail({ k, teamId }: { k: string; teamId: string }) {
  const ck = `${teamId}|${k}`;
  const [d, setD] = useState<Detail | null>(fulls.get(ck) || null);
  const [err, setErr] = useState('');
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let alive = true;
    const load = () =>
      api.get<Detail>(`/customers/${encodeURIComponent(k)}${teamId ? `?teamId=${encodeURIComponent(teamId)}` : ''}`).then(
        (r) => {
          fulls.set(ck, r);
          if (alive) (setD(r), setErr(''));
        },
        (e) => alive && !fulls.get(ck) && setErr(String(e?.message || e)),
      );
    void load();
    let soon: ReturnType<typeof setTimeout> | null = null;
    const later = () => {
      if (soon) clearTimeout(soon);
      soon = setTimeout(() => void load(), 600);
    };
    const threads = () => new Set((fulls.get(ck)?.conversations || []).map((c) => c.threadId));
    const offs = [on('message.created', (m: any) => threads().has(m?.thread_id) && later()), on('message.updated', (m: any) => threads().has(m?.thread_id) && later()), on('channels.conversation', later)];
    const tick = () => document.visibilityState === 'visible' && void load();
    window.addEventListener('focus', tick);
    return () => {
      alive = false;
      if (soon) clearTimeout(soon);
      window.removeEventListener('focus', tick);
      offs.forEach((f) => f());
    };
  }, [ck]);
  // The newest message in view, inside the timeline (the page itself does not move).
  useEffect(() => {
    const el = end.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [d?.lines.length]);

  const back = (
    <Button size="sm" variant="ghost" icon={<ArrowLeft className="h-4 w-4" />} onClick={() => navigate('/dashboard/klanten')}>
      Klanten
    </Button>
  );
  if (!d)
    return (
      <section className="space-y-2" data-testid="customer-detail">
        {back}
        <Card className="p-4 text-sm text-muted">{err ? t('Deze klant is niet gevonden.') : '…'}</Card>
      </section>
    );
  const several = d.conversations.length > 1;
  const days: { day: string; lines: Line[] }[] = [];
  for (const l of d.lines) {
    const day = dayLabel(l.at);
    if (days.at(-1)?.day === day) days.at(-1)!.lines.push(l);
    else days.push({ day, lines: [l] });
  }
  return (
    <section className="space-y-3" data-testid="customer-detail">
      {back}
      <Card className="space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="truncate text-lg font-semibold" translate="no">
            {d.name}
          </h2>
          <StatusText s={d.status} />
        </div>
        <div className="flex flex-wrap gap-2">
          {d.conversations.map((c) => (
            <Button key={c.threadId} size="sm" variant="secondary" icon={(() => {
              const Icon = channelIcon(c.adapter);
              return <Icon className="h-4 w-4" />;
            })()} onClick={() => navigate(`/t/${c.threadId}`)} data-testid="customer-open-thread">
              {several ? t('Open gesprek op {0}', c.channel) : t('Open gesprek')}
            </Button>
          ))}
        </div>
        <p className="text-xs text-muted">{t('Zelf antwoorden doe je in het gesprek, met de knop Zelf antwoorden bovenaan: dat gaat meteen naar de klant.')}</p>
      </Card>
      <Card className="p-0">
        <div ref={end} className="scroll-thin max-h-[70vh] space-y-4 overflow-y-auto p-4" data-testid="customer-timeline">
        {!d.lines.length && <div className="text-sm text-muted">{t('Nog geen berichten.')}</div>}
        {days.map((g) => (
          <div key={g.day} className="space-y-2.5">
            <div className="text-center text-xs text-muted">{t(g.day)}</div>
            {g.lines.map((l) => {
              const theirs = l.who === 'customer';
              const name = l.who === 'owner' ? t('Jij') : l.name || (l.who === 'bot' ? t('Bot') : d.name);
              return (
                <div key={l.id} className={cx('flex', theirs ? 'justify-start' : 'justify-end')} data-testid="customer-line">
                  <div className="max-w-[85%] space-y-1">
                    <a href={`#/t/${l.threadId}`} className={cx('flex gap-1.5 text-xs text-muted hover:text-fg', theirs ? '' : 'justify-end')}>
                      <span translate="no">{name}</span>
                      <span>·</span>
                      <span translate="no">{l.channel}</span>
                      <span>·</span>
                      <span>{new Date(l.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                    </a>
                    <div className={cx('whitespace-pre-wrap break-words rounded-2xl px-3 py-2 text-sm [overflow-wrap:anywhere]', theirs ? 'bg-surface-2' : 'border border-line bg-surface', l.state && 'opacity-70')} translate="no">
                      {l.text}
                    </div>
                    {l.state && <div className="text-end text-xs text-muted">{t(NOT_SENT[l.state])}</div>}
                  </div>
                </div>
              );
            })}
          </div>
        ))}
        </div>
      </Card>
    </section>
  );
}
