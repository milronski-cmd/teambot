import { useSyncExternalStore } from 'react';
import { Square } from 'lucide-react';
import { api, disconnectWs, setToken } from '../lib/api';
import { useApp } from '../lib/store';
import { BotFace } from '../components/BotFace';
import { cx, toast } from '../components/ui';
import { saveLock } from './lockCore';
import { t } from '../lib/i18n';
import { useAccent } from './theme';
import { accentById, DEFAULT_ACCENT } from './accent';

/** Stops every running task of this user (the global emergency stop). */
export async function stopAll() {
  try {
    const r = await api.post<{ stopped: number }>('/stop-all');
    toast(r.stopped ? `${r.stopped === 1 ? '1 taak' : `${r.stopped} taken`} gestopt` : 'Er liep niets; alles staat al stil', 'ok');
  } catch (e: any) {
    toast(e.message, 'danger');
  }
}

/**
 * "Alles stoppen". Hidden while nothing runs, unless `always` (Meer on the phone: always in reach): then it stays
 * visible and says calmly that nothing runs, and pressing it still stops everything that might have started.
 */
export function StopAllButton({ className, compact, always }: { className?: string; compact?: boolean; always?: boolean }) {
  const runs = useApp((s) => s.runs.length);
  if (!runs && !always) return null;
  if (!runs)
    return (
      <button
        onClick={stopAll}
        title="Stopt alle lopende taken van je bots"
        className={cx('flex h-8 w-full items-center justify-center gap-2 rounded-control border border-line bg-surface text-[13px] font-semibold text-muted hover:bg-surface-2 hover:text-fg coarse:h-11', className)}
      >
        <Square className="h-3 w-3 fill-current" aria-hidden /> Alles stoppen <span className="font-medium">· er loopt niets</span>
      </button>
    );
  if (compact)
    return (
      <button
        onClick={stopAll}
        className={cx('flex shrink-0 items-center gap-1.5 rounded-full bg-danger-soft px-3.5 text-[13px] font-bold text-danger', /(^|\s)h-\d/.test(className || '') ? '' : 'h-11', className)}
        aria-label={t('Alles stoppen ({0, plural, one {# taak} other {# taken}} bezig)', runs)}
        title="Stopt alle lopende taken van je bots"
      >
        {/* "Alles stoppen" is the visible text and the start of the name; the count is drawn by the style (the name says it
            in words: checkers compare without what is between brackets). */}
        <Square className="h-3 w-3 fill-current" aria-hidden /> Alles stoppen
        <span data-count={runs} className="flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-danger px-1 text-[11px] tabular-nums text-danger-fg after:content-[attr(data-count)]" aria-hidden />
      </button>
    );
  return (
    <button
      onClick={stopAll}
      title="Stopt alle lopende taken van je bots"
      className={cx('flex h-8 w-full items-center gap-2 rounded-control px-2.5 text-[12.5px] font-semibold text-danger transition-colors hover:bg-danger-soft coarse:h-11', className)}
    >
      <Square className="h-3 w-3 fill-current" aria-hidden /> Alles stoppen ({runs})
    </button>
  );
}

export async function logout() {
  // The app lock belongs to whoever was signed in on this device.
  saveLock(null);
  await api.post('/auth/logout').catch(() => {});
  disconnectWs();
  setToken(null);
  location.hash = '#/';
  location.reload();
}

/**
 * TeamBot's own mark: the figure of the app icon. Tangerine as always with the standard look; with an accent colour
 * (Instellingen › Uiterlijk) the figure takes that colour.
 */
export function Mark({ size = 24, accent }: { size?: number; accent?: string }) {
  const current = useAccent();
  const id = accent ?? current;
  const color = id === DEFAULT_ACCENT ? 'tangerine' : accentById(id).logo;
  return <BotFace seed="TeamBot" traits={{ shape: 'squircle', color, eyes: 'bean', mouth: 'smile', extra: 'antenna', cheeks: true }} size={size} />;
}

// ---- the folded sidebar (only faces), kept on this device ----
const FOLD_KEY = 'tb_side_folded';
const foldListeners = new Set<() => void>();
function readFolded(): boolean {
  try {
    return localStorage.getItem(FOLD_KEY) === '1';
  } catch {
    return false;
  }
}
/** Fold or unfold the sidebar (desktop): folded it shows the faces of the bots and the fixed places as icons. */
export function toggleSidebarFolded() {
  try {
    localStorage.setItem(FOLD_KEY, readFolded() ? '0' : '1');
  } catch {
    /* not kept: nothing changes */
  }
  foldListeners.forEach((f) => f());
}
export function useSidebarFolded(): boolean {
  const own = useSyncExternalStore(
    (f) => (foldListeners.add(f), () => foldListeners.delete(f)),
    readFolded,
    () => false,
  );
  return own;
}
