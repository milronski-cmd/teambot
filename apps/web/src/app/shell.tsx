import { createContext, lazy, Suspense, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { Menu, Moon, Search, Sun, X } from "lucide-react";
import { useApiQuery, useConnectionState, useServices } from "../api/hooks.ts";
import { useI18n } from "../i18n/i18n.tsx";
import { useTheme } from "../lib/theme.tsx";
import { cn } from "../lib/cn.ts";
import { KeyHint } from "../components/common.tsx";
import { Toaster } from "../components/toaster.tsx";
import { HaltedBanner, KillSwitch } from "./kill-switch.tsx";
import { useSwitchLocale } from "./locale-sync.tsx";
import { useSwitchTheme } from "./theme-sync.tsx";
import { NAV, NAV_GROUPS, type NavItem } from "./nav.ts";

const CommandBar = lazy(() => import("./command-bar.tsx").then((m) => ({ default: m.CommandBar })));

/** Ctrl/Cmd+K toggles the command bar; its code loads the first time it opens. */
function useCommandBarState() {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setLoaded(true);
        setOpen((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return useMemo(
    () => ({
      open,
      loaded,
      setOpen(v: boolean) {
        if (v) setLoaded(true);
        setOpen(v);
      },
    }),
    [open, loaded],
  );
}

const CommandBarContext = createContext<{ openCommandBar: () => void }>({ openCommandBar: () => {} });

/** Opens the command bar (the same as Ctrl K) from anywhere in the shell. */
export function useCommandBar() {
  return useContext(CommandBarContext);
}

export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("flex items-center gap-2", className)}>
      <svg viewBox="0 0 32 32" className="size-6" aria-hidden="true">
        <rect width="32" height="32" rx="8" className="fill-accent" />
        <circle cx="11" cy="13" r="3" className="fill-accent-ink" />
        <circle cx="21" cy="13" r="3" className="fill-accent-ink" />
        <path d="M9 21c2 2.5 12 2.5 14 0" strokeWidth="2.2" fill="none" strokeLinecap="round" className="stroke-accent-ink" />
      </svg>
      <span className="font-display text-md font-semibold tracking-[-0.01em] text-ink">TeamBot</span>
    </span>
  );
}

function NavLink({ item, badge, onNavigate }: { item: NavItem; badge?: number; onNavigate?: () => void }) {
  const { t } = useI18n();
  const Icon = item.icon;
  return (
    <Link
      to={item.to}
      onClick={onNavigate}
      activeOptions={{ exact: item.to === "/" }}
      className="group flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-base text-ink-2 transition-colors hover:bg-hover hover:text-ink data-[status=active]:bg-surface data-[status=active]:font-medium data-[status=active]:text-ink data-[status=active]:shadow-raised dark:data-[status=active]:bg-hover"
    >
      <Icon className="size-4 shrink-0 text-ink-3 group-hover:text-ink-2 group-data-[status=active]:text-accent-text" aria-hidden="true" />
      <span className="flex-1 truncate">{t(item.label)}</span>
      {badge ? (
        <span className="tabular min-w-5 rounded-full bg-accent px-1.5 text-center text-2xs font-semibold leading-[18px] text-accent-ink" aria-label={t("nav.waitingCount", { count: badge })}>
          {badge}
        </span>
      ) : null}
    </Link>
  );
}

function ConnectionIndicator() {
  const { t } = useI18n();
  const state = useConnectionState();
  const { demo } = useServices();
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs text-ink-3" role="status">
      <span
        aria-hidden="true"
        className={cn("size-1.5 shrink-0 rounded-full", state === "live" ? "bg-success" : state === "stopped" ? "bg-field" : "bg-warning animate-breathe")}
      />
      <span className="truncate">{t(`connection.${state}`)}</span>
      {demo ? <span className="rounded-full border border-line-strong px-1.5 text-2xs font-medium text-ink-2">{t("connection.demo")}</span> : null}
    </div>
  );
}

/** Approvals and questions that wait for the person: the same count as the Inbox and Today. */
function usePendingApprovals(): number {
  const approvals = useApiQuery("approvals");
  const today = useApiQuery("today");
  return (approvals.data?.filter((a) => a.status === "pending").length ?? 0) + (today.data?.questions.length ?? 0);
}

function Sidebar({ onNavigate, onSearch }: { onNavigate?: () => void; onSearch: () => void }) {
  const { t, locale } = useI18n();
  const switchLocale = useSwitchLocale();
  const { resolved } = useTheme();
  const switchTheme = useSwitchTheme();
  const waiting = usePendingApprovals();
  return (
    <div className="flex h-full flex-col px-3 pb-3 pt-4">
      <div className="px-2.5 pb-4">
        <Logo />
      </div>
      <button
        type="button"
        onClick={onSearch}
        className="mb-5 flex h-9 items-center gap-2 rounded-lg border border-line bg-surface px-2.5 text-sm text-ink-3 shadow-raised transition-colors hover:border-line-strong hover:text-ink-2"
      >
        <Search className="size-4 shrink-0" aria-hidden="true" />
        <span className="flex-1 truncate text-start">{t("command.open")}</span>
        <KeyHint>Ctrl K</KeyHint>
      </button>
      <nav aria-label={t("nav.label")} className="-mx-1 flex-1 space-y-5 overflow-y-auto px-1">
        {NAV_GROUPS.map((g) => (
          <div key={g.id} className="space-y-0.5">
            {g.label ? <p className="px-2.5 pb-1 text-2xs font-semibold uppercase tracking-[0.06em] text-ink-3">{t(g.label)}</p> : null}
            {NAV.filter((n) => n.group === g.id).map((item) => (
              <NavLink key={item.to} item={item} {...(item.to === "/inbox" ? { badge: waiting } : {})} {...(onNavigate ? { onNavigate } : {})} />
            ))}
          </div>
        ))}
      </nav>
      <div className="mt-3 space-y-2.5 border-t border-line pt-3">
        <KillSwitch />
        <div className="flex items-center gap-1 ps-1">
          <div className="min-w-0 flex-1">
            <ConnectionIndicator />
          </div>
          <button
            type="button"
            onClick={() => switchTheme(resolved === "dark" ? "light" : "dark")}
            className="rounded-md p-1.5 text-ink-3 hover:bg-hover hover:text-ink"
            aria-label={resolved === "dark" ? t("theme.toLight") : t("theme.toDark")}
            title={resolved === "dark" ? t("theme.toLight") : t("theme.toDark")}
          >
            {resolved === "dark" ? <Sun className="size-4" aria-hidden="true" /> : <Moon className="size-4" aria-hidden="true" />}
          </button>
          <button
            type="button"
            onClick={() => switchLocale(locale === "nl" ? "en" : "nl")}
            className="rounded-md px-1.5 py-1 text-xs font-semibold text-ink-3 hover:bg-hover hover:text-ink"
            aria-label={t("language.switch")}
            title={t("language.switch")}
          >
            {locale === "nl" ? "EN" : "NL"}
          </button>
        </div>
      </div>
    </div>
  );
}

function MobileBar({ menuOpen, onMenu, onSearch }: { menuOpen: boolean; onMenu: () => void; onSearch: () => void }) {
  const { t } = useI18n();
  const waiting = usePendingApprovals();
  return (
    <div className="flex h-12 shrink-0 items-center gap-1 border-b border-line bg-sidebar px-2 md:hidden">
      <button type="button" onClick={onMenu} className="rounded-md p-2 text-ink-2 hover:bg-hover" aria-label={t("nav.menu")} aria-expanded={menuOpen}>
        {menuOpen ? <X className="size-5" aria-hidden="true" /> : <Menu className="size-5" aria-hidden="true" />}
      </button>
      <Link to="/" className="rounded-md px-1">
        <Logo />
      </Link>
      <span className="flex-1" />
      {waiting ? (
        <Link to="/inbox" className="tabular me-1 rounded-full bg-accent px-2 py-0.5 text-xs font-semibold text-accent-ink" aria-label={t("nav.waitingCount", { count: waiting })}>
          {waiting}
        </Link>
      ) : null}
      <button type="button" onClick={onSearch} className="rounded-md p-2 text-ink-2 hover:bg-hover" aria-label={t("command.open")}>
        <Search className="size-5" aria-hidden="true" />
      </button>
    </div>
  );
}

export function AppShell() {
  const { t } = useI18n();
  const bar = useCommandBarState();
  const [menuOpen, setMenuOpen] = useState(false);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  useEffect(() => setMenuOpen(false), [pathname]);
  const ctx = useMemo(() => ({ openCommandBar: () => bar.setOpen(true) }), [bar]);

  return (
    <CommandBarContext.Provider value={ctx}>
      <div className="flex h-full min-h-0">
        <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:start-3 focus:top-3 focus:z-[70] focus:rounded-lg focus:bg-surface focus:px-3 focus:py-2 focus:shadow-float">
          {t("nav.skip")}
        </a>
        <aside className="hidden w-60 shrink-0 border-e border-line bg-sidebar md:block">
          <Sidebar onSearch={() => bar.setOpen(true)} />
        </aside>
        {menuOpen ? (
          <div className="fixed inset-0 z-40 md:hidden">
            <button type="button" className="absolute inset-0 bg-overlay" aria-label={t("common.close")} onClick={() => setMenuOpen(false)} />
            <aside className="absolute inset-y-0 start-0 w-72 max-w-[85vw] border-e border-line bg-sidebar shadow-float animate-fade-in">
              <Sidebar onNavigate={() => setMenuOpen(false)} onSearch={() => bar.setOpen(true)} />
            </aside>
          </div>
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col">
          <MobileBar menuOpen={menuOpen} onMenu={() => setMenuOpen((v) => !v)} onSearch={() => bar.setOpen(true)} />
          <HaltedBanner />
          <main id="main" tabIndex={-1} className="min-h-0 flex-1 overflow-y-auto focus:outline-none">
            <Outlet />
          </main>
        </div>
        {bar.loaded ? (
          <Suspense fallback={null}>
            <CommandBar open={bar.open} onOpenChange={bar.setOpen} />
          </Suspense>
        ) : null}
        <Toaster />
      </div>
    </CommandBarContext.Provider>
  );
}

/** Page container with the standard width and padding. */
export function Page({ children, wide = false, className }: { children: ReactNode; wide?: boolean; className?: string }) {
  return <div className={cn("mx-auto w-full px-4 pb-12 pt-6 sm:px-6 md:px-8 md:pt-8 lg:px-10", wide ? "max-w-[1400px]" : "max-w-[1120px]", className)}>{children}</div>;
}
