import { useSyncExternalStore } from 'react';
import { logoMark } from '../../../shared/logo.js';
import { AlarmClock, Blocks, BookOpen, Ellipsis, Inbox, LayoutGrid, ListTodo, LogOut, Moon, PanelLeftClose, PanelLeftOpen, Search, Settings, Store, Sun } from 'lucide-react';
import { cx } from '../components/ui';
import { t } from '../lib/i18n';
import { useApp } from '../lib/store';
import { NotificationBell } from '../modules/notifications/parts';
import { openPalette } from './CommandPalette';
import { DESTINATIONS } from './nav';
import { AwakeIndicator } from './power';
import { StopAllButton, logout } from './Sidebar';
import { ChatList, PinnedRows, RailBots } from './ChatList';
import { NewMenu } from './NewMenu';
import { TeamSwitcher } from './TeamSwitcher';
import { setThemePref, useThemePref } from './theme';
import { useBusy, useWaiting } from './status';

/**
 * The main menu on the desktop. Open: one calm sidebar (logo, search, the places as a plain list, the team and its bots,
 * settings at the bottom). Folded: the same menu narrow, the bots as faces. There is no other menu column.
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
  const moreActive = [d.routines, d.memory, d.apps, d.market].some((x) => x.active(route));
  const settingsOn = d.settings.active(route);
  // One row style for the places in the open menu.
  const row = 'flex h-9 items-center gap-3 rounded-lg px-2.5 text-[14px] transition-colors duration-150';
  const moreItems = [
    [d.routines, AlarmClock],
    [d.memory, BookOpen],
    [d.apps, Blocks],
    [d.market, Store],
  ] as const;

  // Open: one sidebar like a modern AI app (4.18.14): logo, search pill, the places with their names, then the bots as
  // the conversation list, and the small tools at the bottom. Folded it is the icon rail below.
  if (open)
    return (
      <nav aria-label="Hoofdmenu" data-testid="navrail" data-open className="tb-rail relative z-20 flex w-[284px] shrink-0 flex-col select-none">
        <div className="flex items-center gap-2.5 px-4 pb-3 pt-4">
          <a href="#/" title="TeamBot" className="relative flex size-9 shrink-0 items-center justify-center rounded-[11px] bg-black ring-1 ring-white/10 transition duration-150 hover:opacity-90">
            <svg viewBox="0 0 512 512" className="size-7" aria-hidden dangerouslySetInnerHTML={{ __html: logoMark('var(--color-brand)', '#000') }} />
            {busy.length > 0 && <span className="absolute -end-1 -top-1 size-2.5 animate-pulse rounded-full bg-ok ring-2 ring-rail" aria-hidden />}
            {!online && <span className="absolute -bottom-0.5 -end-0.5 size-2.5 rounded-full bg-warn ring-2 ring-rail" aria-hidden />}
          </a>
          <div className="min-w-0 flex-1 text-[17px] font-semibold tracking-tight text-fg" translate="no">
            TeamBot
          </div>
          <NotificationBell className="flex size-8 items-center justify-center rounded-full text-muted transition-colors hover:bg-surface-2 hover:text-fg" />
        </div>

        <div className="px-3 pb-2">
          <button type="button" onClick={() => openPalette()} title={`${t('Zoeken')} (Ctrl K)`} className="group flex h-9 w-full items-center gap-3 rounded-lg px-2.5 text-[14px] text-muted transition-colors duration-150 hover:bg-surface-2/70 hover:text-fg">
            <Search className="size-[18px] shrink-0 stroke-[1.75]" aria-hidden />
            <span className="flex-1 text-start">{t('Zoeken')}</span>
          </button>
        </div>

        {/* The places as a plain list (30 Nov 2026, the owner: "rustig, duidelijk, net als Grok"): a small line icon, the
            name in full, a quiet count. */}
        <div className="space-y-px px-3 pb-1">
          {(
            [
              ['dashboard', d.dashboard, LayoutGrid, 0],
              ['inbox', d.inbox, Inbox, waiting],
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
                title={count ? `${t(dest.label)}, ${count}` : t(dest.label)}
                className={cx(row, active ? 'bg-surface-2 font-medium text-fg' : 'text-muted hover:bg-surface-2/70 hover:text-fg')}
              >
                <Icon className="size-[18px] shrink-0 stroke-[1.75]" aria-hidden />
                <span className="min-w-0 flex-1 truncate">{t(dest.label)}</span>
                {!!count && <span className="shrink-0 text-[12.5px] tabular-nums text-muted">{count}</span>}
              </a>
            );
          })}
          <div className="relative">
            <button type="button" onClick={toggleMore} aria-expanded={more} aria-haspopup="menu" className={cx(row, 'w-full', more || moreActive ? 'bg-surface-2 text-fg' : 'text-muted hover:bg-surface-2/70 hover:text-fg')}>
              <Ellipsis className="size-[18px] shrink-0 stroke-[1.75]" aria-hidden />
              <span className="flex-1 text-start">{t('Meer')}</span>
            </button>
            {more && (
              <>
                <div className="fixed inset-0 z-30" onClick={toggleMore} aria-hidden />
                <div role="menu" className="absolute start-0 top-full z-40 mt-1 w-56 rounded-xl border border-line bg-surface p-1 shadow-pop">
                  {moreItems.map(([dest, Icon]) => (
                    <a key={dest.href} role="menuitem" href={dest.href} onClick={toggleMore} className={cx('flex h-9 items-center gap-3 rounded-lg px-2.5 text-[14px] transition-colors hover:bg-surface-2', dest.active(route) ? 'font-medium text-fg' : 'text-muted hover:text-fg')}>
                      <Icon className="size-[18px] shrink-0 stroke-[1.75]" aria-hidden />
                      {t(dest.label)}
                    </a>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1 px-3 pb-1 pt-4">
          <TeamSwitcher className="min-w-0 flex-1" compact />
          <NewMenu />
        </div>
        <PinnedRows route={route} className="px-2" />
        <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-2 pb-2">
          <ChatList route={route} pinned="apart" order={false} />
        </div>

        <div className="space-y-1 px-3 pb-3 pt-2">
          <StopAllButton />
          <AwakeIndicator className="w-full rounded-full" />
          <div className="flex items-center gap-1 pt-1">
            <a href={d.settings.href} aria-current={settingsOn ? 'page' : undefined} className={cx('flex h-9 flex-1 items-center gap-3 rounded-lg px-2.5 text-[14px] transition-colors', settingsOn ? 'bg-surface-2 font-medium text-fg' : 'text-muted hover:bg-surface-2/70 hover:text-fg')}>
              <Settings className="size-[18px] shrink-0 stroke-[1.75]" aria-hidden />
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
        <a href="#/" title="TeamBot" className="relative flex size-9 shrink-0 items-center justify-center rounded-[11px] bg-black ring-1 ring-white/10 transition hover:opacity-90">
          <svg viewBox="0 0 512 512" className="size-7" aria-hidden dangerouslySetInnerHTML={{ __html: logoMark('var(--color-brand)', '#000') }} />
          {busy.length > 0 && <span className="absolute -end-1 -top-1 size-2.5 animate-pulse rounded-full bg-ok ring-2 ring-rail" aria-hidden />}
          {!online && <span className="absolute -bottom-0.5 -end-0.5 size-2.5 rounded-full bg-warn ring-2 ring-rail" aria-hidden />}
        </a>
        <button type="button" onClick={() => openPalette()} aria-label={`${t('Zoeken')} (Ctrl K)`} data-tip={`${t('Zoeken')} (Ctrl K)`} className={cx(icon, 'mt-1.5')}>
          <Search className="size-[17px]" aria-hidden />
        </button>
      </div>

      <div className="mt-2 flex flex-col items-center gap-0.5 px-2">
        {(
          [
            ['dashboard', d.dashboard, LayoutGrid, 0],
            ['inbox', d.inbox, Inbox, waiting],
            ['tasks', d.tasks, ListTodo, 0],
          ] as const
        ).map(([id, dest, Icon, count]) => {
          const active = dest.active(route);
          const name = t(dest.label);
          return (
            <a key={id} href={dest.href} data-testid={`nav-${id}`} aria-current={active ? 'page' : undefined} aria-label={count ? `${name}, ${count}` : name} data-tip={name} className={cx(icon, active && 'bg-surface-2 text-fg')}>
              <Icon className="size-[19px] stroke-[1.75]" aria-hidden />
              {!!count && <span className="absolute -end-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-surface-3 px-1 text-[10px] font-semibold tabular-nums text-fg ring-2 ring-rail">{count}</span>}
            </a>
          );
        })}
        <div className="relative">
          <button type="button" onClick={toggleMore} aria-expanded={more} aria-haspopup="menu" aria-label={t('Meer')} data-tip={more ? undefined : t('Meer')} className={cx(icon, (more || moreActive) && 'bg-surface-2 text-fg')}>
            <Ellipsis className="size-[19px] stroke-[1.75]" aria-hidden />
          </button>
          {more && (
            <>
              <div className="fixed inset-0 z-30" onClick={toggleMore} aria-hidden />
              <div role="menu" className="absolute start-full top-0 z-40 ms-2 w-56 rounded-xl border border-line bg-surface p-1 shadow-pop">
                {moreItems.map(([dest, Icon]) => (
                  <a key={dest.href} role="menuitem" href={dest.href} onClick={toggleMore} className={cx('flex h-9 items-center gap-3 rounded-lg px-2.5 text-[14px] transition-colors hover:bg-surface-2', dest.active(route) ? 'font-medium text-fg' : 'text-muted hover:text-fg')}>
                    <Icon className="size-[18px] shrink-0 stroke-[1.75]" aria-hidden />
                    {t(dest.label)}
                  </a>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      <div className="h-3" aria-hidden />
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2 pb-2">
        <RailBots route={route} />
      </div>

      <div className="flex flex-col items-center gap-0.5 px-2 pt-2">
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