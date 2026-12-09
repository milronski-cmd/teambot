import { lazy, Suspense, useEffect, useState, type ReactNode } from "react";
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
import { NAV, type NavItem } from "./nav.ts";

const CommandBar = lazy(() => import("./command-bar.tsx").then((m) => ({ default: m.CommandBar })));

/** Ctrl/Cmd+K toggles the command bar; its code loads the first time it opens. */
function useCommandBar() {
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
  return {
    open,
    loaded,
    setOpen(v: boolean) {
      if (v) setLoaded(true);
      setOpen(v);
    },
  };
}

function Logo() {
  return (
    <span className="flex items-center gap-2">
      <svg viewBox="0 0 32 32" className="size-6" aria-hidden="true">
        <rect width="32" height="32" rx="8" className="fill-accent" />
        <circle cx="11" cy="13" r="3" className="fill-accent-ink" />
        <circle cx="21" cy="13" r="3" className="fill-accent-ink" />
        <path d="M9 21c2 2.5 12 2.5 14 0" strokeWidth="2.2" fill="none" strokeLinecap="round" className="stroke-accent-ink" />
      </svg>
      <span className="text-[15px] font-semibold tracking-[-0.01em] text-ink">TeamBot</span>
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
      className="group flex h-8 items-center gap-2.5 rounded-lg px-2.5 text-[13px] text-ink-2 transition-colors hover:bg-hover hover:text-ink data-[status=active]:bg-surface data-[status=active]:font-medium data-[status=active]:text-ink data-[status=active]:shadow-[0_0_0_1px_var(--line)]"
    >
      <Icon className="size-4 shrink-0 text-ink-3 group-data-[status=active]:text-accent-text" aria-hidden="true" />
      <span className="flex-1 truncate">{t(item.label)}</span>
      {badge ? (
        <span className="tabular rounded-full bg-accent-soft px-1.5 text-[11px] font-semibold text-accent-text" aria-label={t("nav.waitingCount", { count: badge })}>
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
    <div className="flex items-center gap-2 text-xs text-ink-3" role="status">
      <span
        aria-hidden="true"
        className={cn("size-1.5 rounded-full", state === "live" ? "bg-success" : state === "stopped" ? "bg-line-strong" : "bg-warning animate-breathe")}
      />
      <span>{t(`connection.${state}`)}</span>
      {demo ? <span className="ms-auto rounded-full border border-line px-1.5 text-[11px]">{t("connection.demo")}</span> : null}
    </div>
  );
}

function Sidebar({ onNavigate, onSearch }: { onNavigate?: () => void; onSearch: () => void }) {
  const { t, locale } = useI18n();
  const switchLocale = useSwitchLocale();
  const { resolved, setPref } = useTheme();
  const approvals = useApiQuery("approvals");
  const waiting = approvals.data?.filter((a) => a.status === "pending").length ?? 0;
  const groups: { id: NavItem["group"]; label?: ReactNode }[] = [{ id: "work" }, { id: "knowledge", label: t("nav.groupKnowledge") }, { id: "manage", label: t("nav.groupManage") }];
  return (
    <div className="flex h-full flex-col gap-5 px-3 py-4">
      <div className="px-2.5">
        <Logo />
      </div>
      <button
        type="button"
        onClick={onSearch}
        className="flex h-9 items-center gap-2 rounded-lg border border-line bg-surface px-2.5 text-[13px] text-ink-3 transition-colors hover:border-line-strong hover:text-ink-2"
      >
        <Search className="size-4" aria-hidden="true" />
        <span className="flex-1 text-start">{t("command.open")}</span>
        <KeyHint>Ctrl K</KeyHint>
      </button>
      <nav aria-label={t("nav.label")} className="flex-1 space-y-5 overflow-y-auto">
        {groups.map((g) => (
          <div key={g.id} className="space-y-0.5">
            {g.label ? <p className="px-2.5 pb-1 text-xs text-ink-3">{g.label}</p> : null}
            {NAV.filter((n) => n.group === g.id).map((item) => (
              <NavLink key={item.to} item={item} {...(item.to === "/inbox" ? { badge: waiting } : {})} {...(onNavigate ? { onNavigate } : {})} />
            ))}
          </div>
        ))}
      </nav>
      <div className="space-y-3 border-t border-line px-2.5 pt-3">
        <KillSwitch />
        <ConnectionIndicator />
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setPref(resolved === "dark" ? "light" : "dark")}
            className="rounded-md p-1.5 text-ink-3 hover:bg-hover hover:text-ink"
            aria-label={resolved === "dark" ? t("theme.toLight") : t("theme.toDark")}
            title={resolved === "dark" ? t("theme.toLight") : t("theme.toDark")}
          >
            {resolved === "dark" ? <Sun className="size-4" aria-hidden="true" /> : <Moon className="size-4" aria-hidden="true" />}
          </button>
          <button
            type="button"
            onClick={() => switchLocale(locale === "nl" ? "en" : "nl")}
            className="rounded-md px-1.5 py-1 text-xs font-medium text-ink-3 hover:bg-hover hover:text-ink"
            aria-label={t("language.switch")}
          >
            {locale === "nl" ? "EN" : "NL"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function AppShell() {
  const { t } = useI18n();
  const bar = useCommandBar();
  const [menuOpen, setMenuOpen] = useState(false);
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  useEffect(() => setMenuOpen(false), [pathname]);

  return (
    <div className="flex h-full min-h-0">
      <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:start-3 focus:top-3 focus:z-[70] focus:rounded-lg focus:bg-surface focus:px-3 focus:py-2 focus:shadow-float">
        {t("nav.skip")}
      </a>
      <aside className="hidden w-60 shrink-0 border-e border-line bg-sidebar md:block">
        <Sidebar onSearch={() => bar.setOpen(true)} />
      </aside>
      {menuOpen ? (
        <div className="fixed inset-0 z-40 md:hidden">
          <button type="button" className="absolute inset-0 bg-black/30" aria-label={t("common.close")} onClick={() => setMenuOpen(false)} />
          <aside className="absolute inset-y-0 start-0 w-64 border-e border-line bg-sidebar shadow-float">
            <Sidebar onNavigate={() => setMenuOpen(false)} onSearch={() => bar.setOpen(true)} />
          </aside>
        </div>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col">
        <div className="flex h-12 items-center gap-2 border-b border-line px-3 md:hidden">
          <button type="button" onClick={() => setMenuOpen((v) => !v)} className="rounded-md p-1.5 text-ink-2 hover:bg-hover" aria-label={t("nav.menu")} aria-expanded={menuOpen}>
            {menuOpen ? <X className="size-5" aria-hidden="true" /> : <Menu className="size-5" aria-hidden="true" />}
          </button>
          <Logo />
          <button type="button" onClick={() => bar.setOpen(true)} className="ms-auto rounded-md p-1.5 text-ink-2 hover:bg-hover" aria-label={t("command.open")}>
            <Search className="size-5" aria-hidden="true" />
          </button>
        </div>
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
  );
}

/** Page container with the standard width and padding. */
export function Page({ children, wide = false, className }: { children: ReactNode; wide?: boolean; className?: string }) {
  return <div className={cn("mx-auto w-full px-5 py-8 md:px-10 md:py-10", wide ? "max-w-[1400px]" : "max-w-6xl", className)}>{children}</div>;
}
