import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider, type RouterHistory } from "@tanstack/react-router";
import type { Locale } from "@teambot/contracts";
import type { ApiClient } from "../api/client.ts";
import { ServicesContext, type Services } from "../api/hooks.ts";
import type { LiveEvents } from "../live/events.ts";
import { LiveReplies } from "../live/live-replies.ts";
import { connectLive, type LiveNotice } from "../live/sync.ts";
import { I18nProvider, formatters, translate, useI18n } from "../i18n/i18n.tsx";
import { LocaleSync } from "./locale-sync.tsx";
import { ThemeSync } from "./theme-sync.tsx";
import { ThemeProvider } from "../lib/theme.tsx";
import { toast } from "../components/toaster.tsx";
import { createAppRouter, type HistoryKind } from "./router.tsx";

export interface DashboardDeps {
  /** Typed client over the Api table: `createApiClient({ transport: httpTransport(...) })` or the mock layer. */
  api: ApiClient;
  /** Live events (subscribe side of the EventBus contract): `createSseEvents(...)` or the mock layer. */
  events: LiveEvents;
  /** Router history: "browser" when served by apps/server, "hash" for file:// in Electron, "memory" for tests. */
  history?: HistoryKind | RouterHistory;
  /** Start path for memory history. */
  initialPath?: string;
  /** Forces the UI language; otherwise the stored choice, then Dutch. */
  locale?: Locale;
  /** Marks the UI as running on demo data. */
  demo?: boolean;
  queryClient?: QueryClient;
  /**
   * Builds the URL of a live MJPEG route (path without the /api/v1 prefix) with ?access_token, for <img src>.
   * Omit it when there is no server to stream from; the dashboard then says the live view is unavailable.
   */
  liveUrl?: (path: string) => string | undefined;
}

export interface Dashboard {
  App: () => React.JSX.Element;
  router: ReturnType<typeof createAppRouter>;
  queryClient: QueryClient;
  replies: LiveReplies;
  /** Renders into `el`, starts the live stream; returns an unmount function. */
  mount(el: HTMLElement): () => void;
}

function noticeToast(n: LiveNotice, locale: Locale) {
  if (n.kind === "notification") toast({ title: n.title, body: n.body, tone: n.urgent ? "danger" : "info" });
  else if (n.kind === "system") toast({ title: n.message, tone: n.level === "error" ? "danger" : "warning" });
  else {
    const f = formatters(locale);
    const amount = (v: number) => (n.unit === "usd" ? f.money(v) : translate(locale, n.unit === "turns" ? "notice.turns" : "notice.tokens", { n: f.number(v) }));
    toast({ title: translate(locale, "notice.budget", { scope: n.scope }), body: translate(locale, "notice.budgetBody", { spent: amount(n.spent), limit: amount(n.limit) }), tone: "warning" });
  }
}

function LiveBridge({ services, queryClient }: { services: Services; queryClient: QueryClient }) {
  const { locale } = useI18n();
  const [ref] = useState(() => ({ locale }));
  ref.locale = locale;
  useEffect(() => {
    const off = connectLive({ events: services.events, queryClient, replies: services.replies, notify: (n) => noticeToast(n, ref.locale) });
    services.events.start();
    return () => {
      off();
      services.events.stop();
    };
  }, [services, queryClient, ref]);
  return null;
}

/** Builds the dashboard app around one API client and one live event stream. */
export function createDashboard(deps: DashboardDeps): Dashboard {
  const queryClient =
    deps.queryClient ??
    new QueryClient({ defaultOptions: { queries: { staleTime: 15_000, refetchOnWindowFocus: true, retry: 1 }, mutations: { retry: 0 } } });
  const replies = new LiveReplies();
  const services: Services = { api: deps.api, events: deps.events, replies, demo: deps.demo ?? false, liveUrl: deps.liveUrl ?? (() => undefined) };
  const router = createAppRouter({ ...(deps.history ? { history: deps.history } : {}), ...(deps.initialPath ? { initialPath: deps.initialPath } : {}) });

  function App() {
    return (
      <QueryClientProvider client={queryClient}>
        <ServicesContext.Provider value={services}>
          <I18nProvider {...(deps.locale ? { locale: deps.locale } : {})}>
            <ThemeProvider>
              <LiveBridge services={services} queryClient={queryClient} />
              {services.demo ? null : <LocaleSync />}
              {services.demo ? null : <ThemeSync />}
              <RouterProvider router={router} />
            </ThemeProvider>
          </I18nProvider>
        </ServicesContext.Provider>
      </QueryClientProvider>
    );
  }

  return {
    App,
    router,
    queryClient,
    replies,
    mount(el) {
      const root = createRoot(el);
      root.render(
        <StrictMode>
          <App />
        </StrictMode>,
      );
      return () => root.unmount();
    },
  };
}
