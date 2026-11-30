import { useState } from 'react';
import { api } from '../../lib/api';
import { Button, toastError } from '../../components/ui';
import { t } from '../../lib/i18n';
import { type MemItem, useMem } from './lib';

/**
 * "Wacht op jou" for memory (4.23.0): everything the bots learned that waits for the owner, not only contradictions.
 * Before, only a conflicting pair showed here and every other proposal sat unseen in Geheugen › Te beoordelen; the
 * owner never saw 50 waiting facts (29 Nov 2026), and until approved no bot reads them.
 *  - "Wat klopt?": a new note contradicts an older one (one short question per pair);
 *  - "Geleerd door je bots": the other proposals, grouped by where they go (Over jou, a bot's kennisbank, ...), each
 *    with Klopt / Weg, and "Alles goedkeuren" per group, except for notes that must be read one by one (outside text
 *    that looks like an instruction, or sensitive).
 */
interface Review {
  proposals: { item: MemItem; conflict: MemItem | null }[];
}

const isConflict = (p: { item: MemItem; conflict: MemItem | null }) => p.item.proposal_reason === 'conflict' && !!p.conflict;
const conflicts = (d: Review | null) => (d?.proposals || []).filter(isConflict);
const learned = (d: Review | null) => (d?.proposals || []).filter((p) => !isConflict(p)).map((p) => p.item);
/** Proposals that must be read one by one: never part of "Alles goedkeuren". */
const oneByOne = (i: MemItem) => i.proposal_reason === 'injection' || i.proposal_reason === 'sensitive';

export function useConflictCount(): number {
  const d = useMem<Review>('/memory/review').data;
  return conflicts(d).length + learned(d).length;
}

function ConflictCard({ p, onDone }: { p: { item: MemItem; conflict: MemItem | null }; onDone(): void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const decide = async (which: 'new' | 'old') => {
    setBusy(which);
    try {
      if (which === 'new') await api.post(`/memory/items/${p.item.id}/approve`, { mode: 'replace' });
      else await api.post(`/memory/items/${p.item.id}/reject`, { reason: 'het oude klopt' });
      onDone();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div role="group" aria-label={t('Wat klopt?')} className="tb-ask tb-in w-full space-y-2 rounded-card border p-4">
      <div className="text-[15px] font-bold leading-snug">Wat klopt?</div>
      <p className="break-words text-[13.5px]">
        <span className="text-muted">{'Nieuw: '}</span>
        <span translate="no">{p.item.content}</span>
      </p>
      <p className="break-words text-[13.5px]">
        <span className="text-muted">{'Stond er al: '}</span>
        <span translate="no">{p.conflict?.content}</span>
      </p>
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" loading={busy === 'new'} disabled={!!busy} onClick={() => decide('new')}>
          Het nieuwe klopt
        </Button>
        <Button size="sm" variant="ghost" loading={busy === 'old'} disabled={!!busy} onClick={() => decide('old')}>
          Het oude klopt
        </Button>
      </div>
    </div>
  );
}

const WHY: Record<string, string> = {
  injection: 'Lijkt op een opdracht uit een mail of webpagina: lees hem eerst.',
  sensitive: 'Gevoelig: lees hem eerst.',
  external: 'Over jou: geldt straks voor alle bots.',
  review: 'Van internet of uit een document.',
};

function groupName(i: MemItem): string {
  if (i.scope === 'about_you') return 'Over jou';
  return i.dossier_title || (i.agent_name ? `Van ${i.agent_name}` : 'Team');
}

function LearnedGroup({ name, items, onDone }: { name: string; items: MemItem[]; onDone(): void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [open, setOpen] = useState(items.length <= 6);
  const act = async (ids: string[], action: 'approve' | 'reject', key: string) => {
    setBusy(key);
    try {
      for (const id of ids) await api.post(`/memory/items/${id}/${action}`, action === 'reject' ? { reason: 'eigenaar: klopt niet' } : {});
      onDone();
    } catch (e) {
      toastError(e);
      onDone();
    } finally {
      setBusy(null);
    }
  };
  const bulk = items.filter((i) => !oneByOne(i)).map((i) => i.id);
  const shown = open ? items : items.slice(0, 3);
  return (
    <div role="group" aria-label={name} className="rounded-card border border-line p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-[15px] font-semibold">
          {name} <span className="font-normal tabular-nums text-muted">{items.length}</span>
        </h3>
        {bulk.length > 1 && (
          <Button size="sm" variant="ghost" loading={busy === 'all'} disabled={!!busy} onClick={() => act(bulk, 'approve', 'all')}>
            Alles goedkeuren{bulk.length < items.length ? ` (${bulk.length})` : ''}
          </Button>
        )}
      </div>
      <ul className="mt-2 divide-y divide-line">
        {shown.map((i) => (
          <li key={i.id} className="flex items-start gap-3 py-2.5">
            <div className="min-w-0 flex-1">
              <p className="break-words text-[13.5px] leading-relaxed" translate="no">
                {i.content}
              </p>
              {(WHY[i.proposal_reason || ''] || i.agent_name) && (
                <p className="mt-0.5 text-xs text-muted">{[i.agent_name, WHY[i.proposal_reason || '']].filter(Boolean).join(' · ')}</p>
              )}
            </div>
            <div className="flex shrink-0 gap-1">
              <Button size="sm" variant="ghost" loading={busy === `ok:${i.id}`} disabled={!!busy} onClick={() => act([i.id], 'approve', `ok:${i.id}`)} aria-label={t('Klopt')}>
                Klopt
              </Button>
              <Button size="sm" variant="ghost" loading={busy === `no:${i.id}`} disabled={!!busy} onClick={() => act([i.id], 'reject', `no:${i.id}`)} aria-label={t('Weg')}>
                Weg
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {!open && items.length > 3 && (
        <button className="mt-1 text-sm text-muted underline-offset-2 hover:underline" onClick={() => setOpen(true)}>
          Toon alle {items.length}
        </button>
      )}
    </div>
  );
}

export function ConflictInbox() {
  const { data, reload } = useMem<Review>('/memory/review');
  const list = conflicts(data);
  const rest = learned(data);
  if (!list.length && !rest.length) return null;
  const groups = new Map<string, MemItem[]>();
  for (const i of rest) groups.set(groupName(i), [...(groups.get(groupName(i)) || []), i]);
  const ordered = [...groups.entries()].sort((a, b) => (a[0] === 'Over jou' ? -1 : b[0] === 'Over jou' ? 1 : b[1].length - a[1].length));
  return (
    <>
      {list.length > 0 && (
        <section aria-labelledby="inbox-memory" className="space-y-3">
          <h2 id="inbox-memory" className="pt-2 text-[15px] font-semibold tracking-tight">
            Geheugen: wat klopt? <span className="font-normal tabular-nums text-muted">{list.length}</span>
          </h2>
          {list.slice(0, 10).map((p) => (
            <ConflictCard key={p.item.id} p={p} onDone={reload} />
          ))}
        </section>
      )}
      {rest.length > 0 && (
        <section aria-labelledby="inbox-learned" className="space-y-3">
          <div className="pt-2">
            <h2 id="inbox-learned" className="text-[15px] font-semibold tracking-tight">
              Geleerd door je bots <span className="font-normal tabular-nums text-muted">{rest.length}</span>
            </h2>
            <p className="text-sm text-muted">Pas na jouw akkoord gebruiken alle bots dit.</p>
          </div>
          {ordered.map(([name, items]) => (
            <LearnedGroup key={name} name={name} items={items} onDone={reload} />
          ))}
        </section>
      )}
    </>
  );
}
