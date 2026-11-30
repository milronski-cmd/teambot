import { useEffect, useState } from 'react';
import { ChevronDown, History } from 'lucide-react';
import { api } from '../lib/api';
import { useApp } from '../lib/store';
import type { Approval } from '../lib/types';
import { BotAvatar, BotFace } from '../components/BotFace';
import { Badge, Button, Card, EmptyState, Page, PageHeader, cx, timeAgo } from '../components/ui';
import { SkeletonRows } from '../components/overview';
import { Segmented } from '../components/SettingControls';
import { MoreInfo } from '../components/MoreInfo';
import { navigate } from '../lib/router';
import { ApprovalCard } from '../shell/ApprovalCard';
import { approvalToolName } from '../shell/approvalLabels';
import { approvalBlocks } from '../../../shared/approvalGroups.js';
import { groupLabel, groupTitle } from '../shell/approvalGroupText';
import { stripRefs } from '../lib/preview';
import { uiModules, useInboxExtraCount } from '../modules';
import { Learned } from './InboxLearned';

/** One request in plain words (4.23.0): "Aan simone@… · Je aanvraag bij KozijnRadar" and the start of the message, not the raw tool call. */
function plainLine(a: Approval): { head: string; sub: string } {
  const i = a.input && typeof a.input === 'object' ? a.input : {};
  const to = i.to || i.recipient || i.email || i.phone || i.chat || '';
  const subject = i.subject || i.title || i.name || '';
  const body = String(i.body || i.text || i.message || i.content || '').replace(/\s+/g, ' ').trim();
  if (to || subject) return { head: [to ? `Aan ${Array.isArray(to) ? to.join(', ') : to}` : '', subject].filter(Boolean).join(' · '), sub: body.slice(0, 160) };
  const sum = stripRefs(a.summary).replace(/^[^·:]{1,40}·\s*[a-z0-9_]+:\s*/i, '');
  return { head: sum.slice(0, 160), sub: '' };
}

/** A form answer is stored as JSON; show its values ("Sanne, herfst"), never the raw JSON. */
function answerText(answer: string): string {
  try {
    const v = JSON.parse(answer);
    if (v && typeof v === 'object' && !Array.isArray(v)) return Object.values(v).filter((x) => x !== '' && x !== null && x !== false).map((x) => (x === true ? 'ja' : String(x))).join(', ');
  } catch {
    /* plain text answer */
  }
  return answer;
}

/**
 * Several requests of one bot for the same action: one block with a line per request, so all of them are in view at
 * once. Each line opens its own card, where it is decided; there is no "allow all" (every request is read).
 */
function ApprovalGroup({ items, name }: { items: Approval[]; name: string }) {
  const [open, setOpen] = useState<string | null>(null);
  const label = groupLabel(items.length, name);
  const title = groupTitle(name, items.length, approvalToolName(items[0]));
  return (
    <Card className="p-3 sm:p-4" role="group" aria-label={label}>
      <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
        <h2 className="text-[15px] font-bold">{title}</h2>
        <span className="text-xs text-muted">Klik op een regel om alles te lezen en te beslissen.</span>
      </div>
      <ul className="mt-2 divide-y divide-line">
        {items.map((a, n) => (
          <li key={a.id} className="py-1.5">
            {open === a.id ? (
              <div className="py-1.5">
                <ApprovalCard a={a} showThreadLink />
              </div>
            ) : (
              <button className="flex w-full items-start gap-2 rounded-lg px-1.5 py-1.5 text-left hover:bg-surface-2 coarse:min-h-11" onClick={() => setOpen(a.id)} aria-expanded={false}>
                <span className="mt-0.5 w-5 shrink-0 text-right text-xs font-semibold text-muted">{n + 1}</span>
                <span className="min-w-0 flex-1">
                  <span className="line-clamp-1 break-words text-sm font-medium">{plainLine(a).head}</span>
                  {plainLine(a).sub && <span className="line-clamp-1 break-words text-[13px] text-muted">{plainLine(a).sub}</span>}
                </span>
                <ChevronDown className="mt-0.5 h-4 w-4 shrink-0 text-muted" aria-hidden />
              </button>
            )}
          </li>
        ))}
      </ul>
    </Card>
  );
}

/** The order of the sections in Wacht op jou: what blocks work first, what the bots learned last. */
const ORDER = ['teamdata', 'quality', 'channels', 'skills', 'rooms', 'routines', 'memory'];
const NAMES: Record<string, string> = { teamdata: 'Taken en beslissingen', quality: 'Te controleren', channels: 'Klanten', skills: 'Skills', rooms: 'Voorstellen', routines: 'Kansen', memory: 'Geleerd' };

/**
 * One calm line on top (4.23.0): what waits, per kind, each a jump to its section, so nothing is missed further down.
 * Every module's count hook is called in the same order on every render (the list of modules never changes).
 */
function Overview({ approvals }: { approvals: number }) {
  const counts = uiModules.filter((m) => m.inbox?.useCount).map((m) => ({ id: m.id, n: m.inbox!.useCount!() }));
  const parts = [{ id: 'approvals', n: approvals }, ...[...counts].sort((x, y) => (ORDER.indexOf(x.id) + 1 || 99) - (ORDER.indexOf(y.id) + 1 || 99))].filter((p) => p.n > 0);
  if (parts.length < 2) return null;
  const go = (id: string) => document.getElementById(`inbox-sec-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  return (
    <nav aria-label="Wat er op je wacht" className="flex flex-wrap gap-x-4 gap-y-1 pb-1 text-sm text-muted">
      {parts.map((p) => (
        <button key={p.id} type="button" onClick={() => go(p.id)} className="rounded hover:text-fg hover:underline underline-offset-4">
          {p.id === 'approvals' ? 'Toestemming' : NAMES[p.id] || uiModules.find((m) => m.id === p.id)?.label} <span className="tabular-nums text-fg">{p.n}</span>
        </button>
      ))}
    </nav>
  );
}

/** "Wacht op jou": every pending question/approval across bots, plus a history of decisions. */
export function InboxPage() {
  const pending = useApp((s) => s.approvals);
  const agents = useApp((s) => s.agents);
  const extra = useInboxExtraCount();
  const [tab, setTab] = useState<'open' | 'learned' | 'history'>('open');
  const [history, setHistory] = useState<Approval[] | null>(null);
  useEffect(() => {
    if (tab === 'history') api.get<Approval[]>('/approvals?status=all').then((l) => setHistory(l.filter((a) => a.status !== 'pending'))).catch(() => setHistory([]));
  }, [tab]);
  const statusTone = { approved: 'ok', denied: 'danger', expired: 'neutral', pending: 'warn' } as const;
  const statusText = { approved: 'Toegestaan', denied: 'Geweigerd', expired: 'Verlopen', pending: 'Open' };
  return (
    <Page>
      <PageHeader
        title="Wacht op jou"
        subtitle={
          <>
            Vragen en goedkeuringen van je bots. <MoreInfo>Een melding keurt nooit vanzelf iets goed: je beslist hier of in het gesprek.</MoreInfo>
          </>
        }
        width="3xl"
      />
      <div className="mx-auto max-w-3xl px-4 pb-8 pt-3 sm:px-6">
        <Segmented<'open' | 'learned' | 'history'>
          label="Wat je ziet"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'open', label: `Open (${pending.length + extra})` },
            { value: 'learned', label: 'Geleerd' },
            { value: 'history', label: 'Geschiedenis' },
          ]}
        />
        <div key={tab} className="tb-in space-y-3 pt-4">
          {tab === 'open' && <Overview approvals={pending.length} />}
          {tab === 'open' &&
            (pending.length === 0 && extra === 0 ? (
              <EmptyState
                art={<BotFace seed="inbox-rust" traits={{ shape: 'squircle', color: 'mint', eyes: 'happy', mouth: 'smile', extra: 'none', cheeks: true }} mood="done" size={72} />}
                title="Niets dat op je wacht"
                action={<Button onClick={() => navigate('/')}>Naar je chats</Button>}
              >
                Vraagt een bot iets, dan zie je het hier.
              </EmptyState>
            ) : (
              <div id="inbox-sec-approvals" className="scroll-mt-4 space-y-3">
                {approvalBlocks(pending).map((b) => (b.kind === 'one' ? <ApprovalCard key={b.a.id} a={b.a} showThreadLink /> : <ApprovalGroup key={b.key} items={b.items} name={agents.find((x) => x.id === b.agentId)?.name || 'Bot'} />))}
              </div>
            ))}
          {tab === 'open' &&
            [...uiModules]
              .sort((x, y) => (ORDER.indexOf(x.id) + 1 || 99) - (ORDER.indexOf(y.id) + 1 || 99))
              .map((m) => {
                const Section = m.inbox?.component;
                return Section ? (
                  <div key={m.id} id={`inbox-sec-${m.id}`} className="scroll-mt-4 space-y-3">
                    <Section />
                  </div>
                ) : null;
              })}
          {tab === 'learned' && <Learned onOpen={() => setTab('open')} />}
          {tab === 'history' &&
            (history === null ? (
              <SkeletonRows n={4} />
            ) : history.length === 0 ? (
              <Card>
                <EmptyState icon={<History />} title="Nog geen geschiedenis" action={<Button onClick={() => setTab('open')}>Naar open vragen</Button>}>
                  Beslissingen die je neemt, verschijnen hier.
                </EmptyState>
              </Card>
            ) : (
              <ul className="divide-y divide-line overflow-hidden rounded-card border border-line bg-surface">
                {history.map((a) => {
                  const agent = agents.find((x) => x.id === a.agent_id);
                  return (
                    <li key={a.id} className="flex items-start gap-3 px-4 py-3 text-sm">
                      <BotAvatar bot={agent || { id: a.agent_id, name: 'bot' }} size={30} />
                      <div className="min-w-0 flex-1">
                        <div className="line-clamp-2 font-semibold [overflow-wrap:anywhere]">{stripRefs(a.summary)}</div>
                        <div className="mt-0.5 text-xs text-muted [overflow-wrap:anywhere]">
                          {agent?.name || 'Bot'} · {approvalToolName(a)} · {timeAgo(a.created_at)}
                          {a.answer ? ` · antwoord: ${answerText(a.answer).slice(0, 80)}` : ''}
                        </div>
                      </div>
                      <Badge tone={statusTone[a.status]}>{statusText[a.status]}</Badge>
                    </li>
                  );
                })}
              </ul>
            ))}
        </div>
      </div>
    </Page>
  );
}
