import { useEffect, useSyncExternalStore } from 'react';
import { AlarmClock, Blocks, Brain, Ellipsis, Hand, LayoutGrid, ListTodo, LogOut, Moon, PanelLeftClose, PanelLeftOpen, Search, Settings, Store, Sun } from 'lucide-react';
import { cx } from '../components/ui';
import { t } from '../lib/i18n';
import { useApp } from '../lib/store';
import { NotificationBell } from '../modules/notifications/parts';
import { openPalette } from './CommandPalette';
import { DESTINATIONS } from './nav';
import { AwakeIndicator } from './power';
import { Mark, StopAllButton, logout } from './Sidebar';
import { ChatList, PinnedRows, RailBots } from './ChatList';
import { NewMenu } from './NewMenu';
import { TeamSwitcher } from './TeamSwitcher';
import { setThemePref, useThemePref } from './theme';
import { useBusy, useWaiting } from './status';

/**
 * The main menu on the desktop. Open: one sidebar like a modern AI app (logo, search, the four places, the team and its
 * bots, settings at the bottom). Folded: the same menu narrow, the bots as faces. There is no other menu column.
 */

// 4.18.19: a new key, so the new open menu shows once also for whoever had folded the old one.
const KEY = 'tb_nav_open2';
const listeners = new Set<() => void>();
const readOpen = () => {
  try {
    return localStorage.getItem(KEY) !== '0';
  } catch {
    return false;
  }
};
function toggleOpen() {
  try {
    localStorage.setItem(KEY, readOpen() ? '0' : '1');
  } catch {
    /* not kept */
  }
  listeners.forEach((f) => f());
}
const MORE_KEY = 'tb_nav_more';
const readMore = () => {
  try {
    return localStorage.getItem(MORE_KEY) === '1';
  } catch {
    return false;
  }
};
function toggleMore() {
  try {
    localStorage.setItem(MORE_KEY, readMore() ? '0' : '1');
  } catch {
    /* not kept */
  }
  listeners.forEach((f) => f());
}
function useMoreOpen(): boolean {
  return useSyncExternalStore(
    (f) => (listeners.add(f), () => listeners.delete(f)),
    readMore,
    () => false,
  );
}

export function useNavOpen(): boolean {
  return useSyncExternalStore(
    (f) => (listeners.add(f), () => listeners.delete(f)),
    readOpen,
    () => false,
  );
}

export function NavRail({ route }: { route: string[] }) {
  const d = DESTINATIONS;
  const open = useNavOpen();
  const waiting = useWaiting();
  const { busy } = useBusy();
  const mode = useApp((s) => s.mode);
  const online = useApp((s) => s.online);
  const theme = useThemePref();
  const isDark = theme === 'dark' || (theme === 'system' && typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  const more = useMoreOpen();
  // Escape closes the Meer menu, like every other menu.
  useEffect(() => {
    if (!more) return;
    const k = (e: KeyboardEvent) => e.key === 'Escape' && readMore() && toggleMore();
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  }, [more]);
  const moreActive = [d.routines, d.memory, d.apps, d.market].some((x) => x.active(route));
  const settingsOn = d.settings.active(route);

  // Open: one sidebar like a modern AI app (4.18.14): logo, search pill, the places with their names, then the bots as
  // the conversation list, and the small tools at the bottom. Folded it is the icon rail below.
  if (open)
    return (
      <nav aria-label="Hoofdmenu" data-testid="navrail" data-open className="tb-rail relative z-20 flex w-[284px] shrink-0 flex-col select-none">
        <div className="flex items-center gap-2.5 px-4 pb-2 pt-4">
          {/* The 3D robot of the first versions (30 Nov 2026, the owner: "het 3d logo van een paar versies terug"). */}
          <a href="#/" title="TeamBot" className="relative flex size-11 shrink-0 items-center justify-center transition hover:opacity-90">
            <Mark size={44} />
            {busy.length > 0 && <span className="absolute -end-1 -top-1 size-2.5 animate-pulse rounded-full bg-ok ring-2 ring-rail" aria-hidden />}
            {!online && <span className="absolute -bottom-0.5 -end-0.5 size-2.5 rounded-full bg-warn ring-2 ring-rail" aria-hidden />}
          </a>
          <div className="min-w-0 flex-1 text-[21px] font-bold tracking-tight text-fg" translate="no">
            TeamBot
          </div>
          <NotificationBell className="flex size-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-fg" />
        </div>

        <div className="px-3 pb-2">
          <button type="button" onClick={() => openPalette()} title={`${t('Zoeken')} (Ctrl K)`} aria-keyshortcuts="Control+K" className="flex h-10 w-full items-center gap-2.5 rounded-full border border-line-strong bg-surface px-4 text-[13.5px] text-muted transition-colors hover:border-fg/25 hover:text-fg">
            <Search className="size-4 shrink-0" aria-hidden />
            <span className="flex-1 text-start">{t('Zoeken')}</span>
            <kbd className="font-mono text-[10.5px] text-muted" aria-hidden>Ctrl K</kbd>
          </button>
        </div>

        {/* The places as four tiles in a row (4.18.18, the owner: "minder druk"): the bots below get the room. */}
        <div className="grid grid-cols-4 gap-1 px-3 pb-1 pt-1">
          {(
            [
              ['dashboard', d.dashboard, LayoutGrid, 0],
              ['inbox', d.inbox, Hand, waiting],
              ['tasks', d.tasks, ListTodo, 0],
            ] as const
          ).map(([id, dest, Icon, count]) => {
            const active = dest.active(route);
            return (
              <a
                key={id}
                href={dest.href}
                data-testid={`nav-${id}`}
                aria-current={active ? 'page' : undefined}
                aria-label={count ? `${t(dest.label)}, ${count}` : t(dest.label)}
                className={cx('group flex flex-col items-center gap-1 rounded-2xl py-2 transition-colors', active ? 'bg-surface-2 text-fg' : 'text-muted hover:bg-surface-2/70 hover:text-fg')}
              >
                <span className="relative">
                  <Icon className={cx('size-[21px]', active ? 'text-brand stroke-[2.2]' : 'stroke-[1.8]')} aria-hidden />
                  {!!count && <span className="absolute -end-2.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-brand px-1 text-[10px] font-bold tabular-nums text-black">{count}</span>}
                </span>
                <span className="max-w-full truncate px-0.5 text-[11px] font-medium">{t(id === 'inbox' ? 'Wacht' : dest.label)}</span>
              </a>
            );
          })}
          <div className="relative">
            <button
              type="button"
              onClick={toggleMore}
              aria-expanded={more}
              aria-haspopup="menu"
              className={cx('flex w-full flex-col items-center gap-1 rounded-2xl py-2 transition-colors', more || moreActive ? 'bg-surface-2 text-fg' : 'text-muted hover:bg-surface-2/70 hover:text-fg')}
            >
              <Ellipsis className={cx('size-[21px]', moreActive ? 'text-brand stroke-[2.2]' : 'stroke-[1.8]')} aria-hidden />
              <span className="text-[11px] font-medium">{t('Meer')}</span>
            </button>
            {more && (
              <>
                <div className="fixed inset-0 z-30" onClick={toggleMore} aria-hidden />
                <div role="menu" className="absolute end-0 top-full z-40 mt-1.5 w-52 rounded-2xl border border-line-strong bg-surface p-1.5 shadow-pop">
                  {(
                    [
                      [d.routines, AlarmClock],
                      [d.memory, Brain],
                      [d.apps, Blocks],
                      [d.market, Store],
                    ] as const
                  ).map(([dest, Icon]) => (
                    <a key={dest.href} role="menuitem" href={dest.href} onClick={toggleMore} className={cx('flex h-10 items-center gap-3 rounded-xl px-3 text-[13.5px] font-medium transition-colors hover:bg-surface-2', dest.active(route) ? 'text-fg' : 'text-muted hover:text-fg')}>
                      <Icon className={cx('size-[18px] shrink-0', dest.active(route) && 'text-brand')} aria-hidden />
                      {t(dest.label)}
                    </a>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1 px-3 pb-1 pt-3">
          <TeamSwitcher className="min-w-0 flex-1" compact />
          <NewMenu />
        </div>
        <PinnedRows route={route} className="px-2" />
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          <ChatList route={route} pinned="apart" order={false} />
        </div>

        <div className="space-y-1 border-t border-line px-3 pb-3 pt-2">
          <StopAllButton />
          <AwakeIndicator className="w-full rounded-full" />
          <div className="flex items-center gap-1 pt-1">
            <a href={d.settings.href} aria-current={settingsOn ? 'page' : undefined} className={cx('flex h-9 flex-1 items-center gap-2.5 rounded-full px-3 text-[13px] font-medium transition-colors', settingsOn ? 'bg-surface-2 text-fg' : 'text-muted hover:bg-surface-2/70 hover:text-fg')}>
              <Settings className="size-[17px] shrink-0" aria-hidden />
              {t(d.settings.label)}
            </a>
            <button type="button" onClick={toggleOpen} aria-expanded data-testid="nav-toggle" aria-label={t('Menu inklappen')} className="flex size-9 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-fg">
              <PanelLeftClose className="size-[17px]" aria-hidden />
            </button>
            <button type="button" onClick={() => setThemePref(isDark ? 'light' : 'dark')} aria-label={isDark ? t('Licht thema') : t('Donker thema')} className="flex size-9 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-fg">
              {isDark ? <Sun className="size-[17px]" /> : <Moon className="size-[17px]" />}
            </button>
            {mode === 'server' && (
              <button type="button" onClick={logout} aria-label="Uitloggen" className="flex size-9 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-fg">
                <LogOut className="size-[17px]" aria-hidden />
              </button>
            )}
          </div>
        </div>
      </nav>
    );

  // Folded (4.20.1): the same menu, only narrow. The owner: "als ik op inklappen klik komt het oude menu er weer" —
  // folding used to show the old icon rail plus the old "Werkruimte" column. Now: logo, search, the four places as
  // icons, the bots as faces, and at the bottom the bell, settings, theme and the button that opens the menu again.
  const icon = 'tb-tip tb-tip-start relative mx-auto flex size-10 items-center justify-center rounded-xl text-muted transition-colors hover:bg-surface-2/70 hover:text-fg';
  return (
    <nav aria-label="Hoofdmenu" data-testid="navrail" className="tb-rail relative z-20 flex w-[72px] shrink-0 flex-col items-stretch py-3 select-none">
      <div className="flex flex-col items-center gap-1.5 px-2">
        <a href="#/" title="TeamBot" className="relative flex size-11 shrink-0 items-center justify-center transition hover:opacity-90">
          <Mark size={38} />
          {busy.length > 0 && <span className="absolute -end-1 -top-1 size-2.5 animate-pulse rounded-full bg-ok ring-2 ring-rail" aria-hidden />}
          {!online && <span className="absolute -bottom-0.5 -end-0.5 size-2.5 rounded-full bg-warn ring-2 ring-rail" aria-hidden />}
        </a>
        <button type="button" onClick={() => openPalette()} aria-label={`${t('Zoeken')} (Ctrl K)`} data-tip={`${t('Zoeken')} (Ctrl K)`} className={cx(icon, 'mt-1.5 rounded-full border border-line-strong bg-surface')}>
          <Search className="size-[17px]" aria-hidden />
        </button>
      </div>

      <div className="mt-2 flex flex-col items-center gap-0.5 px-2">
        {(
          [
            ['dashboard', d.dashboard, LayoutGrid, 0],
            ['inbox', d.inbox, Hand, waiting],
            ['tasks', d.tasks, ListTodo, 0],
          ] as const
        ).map(([id, dest, Icon, count]) => {
          const active = dest.active(route);
          const name = t(id === 'inbox' ? 'Wacht' : dest.label);
          return (
            <a key={id} href={dest.href} data-testid={`nav-${id}`} aria-current={active ? 'page' : undefined} aria-label={count ? `${name}, ${count}` : name} data-tip={name} className={cx(icon, active && 'bg-surface-2 text-fg')}>
              <Icon className={cx('size-[20px]', active ? 'text-brand stroke-[2.2]' : 'stroke-[1.8]')} aria-hidden />
              {!!count && <span className="absolute -end-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-brand px-1 text-[10px] font-bold tabular-nums text-black ring-2 ring-rail">{count}</span>}
            </a>
          );
        })}
        <div className="relative">
          <button type="button" onClick={toggleMore} aria-expanded={more} aria-haspopup="menu" aria-label={t('Meer')} data-tip={more ? undefined : t('Meer')} className={cx(icon, (more || moreActive) && 'bg-surface-2 text-fg')}>
            <Ellipsis className={cx('size-[20px]', moreActive ? 'text-brand stroke-[2.2]' : 'stroke-[1.8]')} aria-hidden />
          </button>
          {more && (
            <>
              <div className="fixed inset-0 z-30" onClick={toggleMore} aria-hidden />
              <div role="menu" className="absolute start-full top-0 z-40 ms-2 w-52 rounded-2xl border border-line-strong bg-surface p-1.5 shadow-pop">
                {(
                  [
                    [d.routines, AlarmClock],
                    [d.memory, Brain],
                    [d.apps, Blocks],
                    [d.market, Store],
                  ] as const
                ).map(([dest, Icon]) => (
                  <a key={dest.href} role="menuitem" href={dest.href} onClick={toggleMore} className={cx('flex h-10 items-center gap-3 rounded-xl px-3 text-[13.5px] font-medium transition-colors hover:bg-surface-2', dest.active(route) ? 'text-fg' : 'text-muted hover:text-fg')}>
                    <Icon className={cx('size-[18px] shrink-0', dest.active(route) && 'text-brand')} aria-hidden />
                    {t(dest.label)}
                  </a>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      <div className="mx-auto my-2 h-px w-7 bg-line-strong/70" aria-hidden />
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2 pb-2">
        <RailBots route={route} />
      </div>

      <div className="flex flex-col items-center gap-0.5 border-t border-line px-2 pt-2">
        <StopAllButton compact className="h-9 w-10 justify-center px-0 [&>span]:hidden" />
        <NotificationBell className={icon} />
        <a href={d.settings.href} aria-current={settingsOn ? 'page' : undefined} aria-label={t(d.settings.label)} data-tip={t(d.settings.label)} className={cx(icon, settingsOn && 'bg-surface-2 text-fg')}>
          <Settings className="size-[18px]" aria-hidden />
        </a>
        <button type="button" onClick={() => setThemePref(isDark ? 'light' : 'dark')} aria-label={isDark ? t('Licht thema') : t('Donker thema')} data-tip={isDark ? t('Licht thema') : t('Donker thema')} className={icon}>
          {isDark ? <Sun className="size-[18px]" /> : <Moon className="size-[18px]" />}
        </button>
        {mode === 'server' && (
          <button type="button" onClick={logout} aria-label="Uitloggen" data-tip="Uitloggen" className={icon}>
            <LogOut className="size-[18px]" aria-hidden />
          </button>
        )}
        <button type="button" onClick={toggleOpen} aria-expanded={false} data-testid="nav-toggle" aria-label={t('Menu uitklappen')} data-tip={t('Menu uitklappen')} className={icon}>
          <PanelLeftOpen className="size-[18px]" aria-hidden />
        </button>
      </div>
    </nav>
  );
}