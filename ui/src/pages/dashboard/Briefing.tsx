import { useEffect, useState } from 'react';
import { api } from '../../lib/api';
import { t } from '../../lib/i18n';
import { Card, SectionTitle, cx, listTime } from '../../components/ui';
import { Markdown } from '../../shell/Markdown';
import { OpenApp } from './parts';

interface Briefing {
  text: string;
  at: number;
}

/**
 * Overzicht van het team (1 Dec 2026): the main bot's last overview (teams/briefing.ts: what was done, what changed,
 * what waits on the owner) on the start screen, so he reads it where he starts and not only in the bot's chat. Shown
 * short, the whole text one click away; nothing when there is no overview yet (`quiet`).
 */
export function BriefingCard() {
  const [b, setB] = useState<Briefing | null>(null);
  const [all, setAll] = useState(false);
  useEffect(() => {
    api.get<Briefing>('/proactive/briefing').then(
      (r) => setB(r && typeof r.text === 'string' ? r : { text: '', at: 0 }),
      () => setB({ text: '', at: 0 }),
    );
  }, []);
  if (!b || !b.text.trim()) return null;
  // The overview is a few blocks ("**Gedaan**", "**Veranderd**", "**Wacht op jou**" …); short shows the first two.
  const blocks = b.text.trim().split(/\n{2,}/);
  const long = blocks.length > 2 || b.text.length > 900;
  const shown = all || !long ? b.text : blocks.slice(0, 2).join('\n\n');
  return (
    <section className="space-y-2" data-testid="dashboard-briefing">
      <SectionTitle action={<OpenApp href="#/m/routines/werk" label={t('Instellen')} />}>
        {t('Overzicht van het team')}
      </SectionTitle>
      <Card className="p-4">
        {b.at > 0 && <div className="mb-2 text-xs text-muted">{t('Overzicht van {0}', listTime(new Date(b.at).toISOString()))}</div>}
        {/* Short: one line per point, calm; the whole overview with its links one click away. */}
        <Markdown text={shown} className={cx('text-[13px]', !all && '[&_li]:truncate [&_a]:pointer-events-none')} />
        {long && (
          <button type="button" onClick={() => setAll((v) => !v)} className="mt-2 text-[13px] font-medium text-muted hover:text-fg" data-testid="briefing-more">
            {all ? t('Minder tonen') : t('Hele overzicht')}
          </button>
        )}
      </Card>
    </section>
  );
}
