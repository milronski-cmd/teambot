import { useCallback, useEffect, useState } from 'react';
import { Puzzle } from 'lucide-react';
import { api, on } from '../../lib/api';
import { Button, toastError } from '../../components/ui';
import { navigate } from '../../lib/router';
import { t } from '../../lib/i18n';
import type { SkillSummary } from './api';

/**
 * "Wacht op jou": a skill a bot wrote that waits for the owner (it would spend money or write to customers by itself,
 * or the safety scan found something serious; skills/tools.ts ownerFirst). 28 Nov 2026: three such skills only had a
 * notification, and were not where the owner looks for what waits for him. Here: what it is, Publiceren or Bekijken.
 */
let cache: SkillSummary[] | null = null;
const subs = new Set<() => void>();
let wired = false;
let loading = false;

async function load() {
  if (loading) return;
  loading = true;
  try {
    cache = await api.get<SkillSummary[]>('/skills');
  } catch {
    /* the inbox shows nothing extra when the list cannot be read */
  } finally {
    loading = false;
    for (const f of subs) f();
  }
}

function useDrafts(): { drafts: SkillSummary[]; reload(): void } {
  const [, force] = useState(0);
  useEffect(() => {
    const f = () => force((n) => n + 1);
    subs.add(f);
    if (!wired) {
      wired = true;
      on('skills.updated', () => void load());
    }
    if (!cache) void load();
    return () => {
      subs.delete(f);
    };
  }, []);
  const reload = useCallback(() => void load(), []);
  return { drafts: (cache || []).filter((s) => s.status === 'draft'), reload };
}

export function useDraftCount(): number {
  return useDrafts().drafts.length;
}

function DraftCard({ s, onDone }: { s: SkillSummary; onDone(): void }) {
  const [busy, setBusy] = useState(false);
  const publish = async () => {
    setBusy(true);
    try {
      await api.post(`/skills/${s.id}/publish`, {});
      onDone();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div role="group" aria-label={s.name} className="tb-ask tb-in w-full space-y-2 rounded-card border p-4">
      <div className="text-[15px] font-bold leading-snug" translate="no">
        {s.name}
      </div>
      {s.description ? <p className="break-words text-[13.5px] text-muted">{s.description}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="primary" loading={busy} disabled={busy} onClick={publish}>
          Publiceren
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => navigate(`#/m/skills/mine/${s.id}`)}>
          Bekijken
        </Button>
      </div>
    </div>
  );
}

export function DraftInbox() {
  const { drafts, reload } = useDrafts();
  if (!drafts.length) return null;
  return (
    <section aria-labelledby="inbox-skills" className="space-y-3">
      <h2 id="inbox-skills" className="flex items-center gap-2 pt-2 text-[15px] font-bold tracking-tight">
        <Puzzle className="h-4 w-4 text-muted" aria-hidden /> {t('Skills die op jou wachten')} <span className="font-semibold tabular-nums text-muted">{drafts.length}</span>
      </h2>
      {drafts.slice(0, 10).map((s) => (
        <DraftCard key={s.id} s={s} onDone={reload} />
      ))}
    </section>
  );
}
