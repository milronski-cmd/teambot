import {
  createBrowserHistory,
  createHashHistory,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
  type RouterHistory,
} from "@tanstack/react-router";
import { AppShell } from "./shell.tsx";
import { TodayScreen } from "../screens/today.tsx";
import { ChatScreen } from "../screens/chat.tsx";
import { InboxScreen } from "../screens/inbox.tsx";
import { GoalsScreen } from "../screens/goals.tsx";
import { RunsScreen } from "../screens/runs.tsx";
import { DecisionsScreen } from "../screens/decisions.tsx";
import { SkillsScreen } from "../screens/skills.tsx";
import { MemoryScreen } from "../screens/memory.tsx";
import { RoutinesScreen } from "../screens/routines.tsx";
import { LoginsScreen } from "../screens/logins.tsx";
import { NotFound } from "../screens/not-found.tsx";

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

const rootRoute = createRootRoute({ component: AppShell, notFoundComponent: NotFound });

const routes = [
  createRoute({ getParentRoute: () => rootRoute, path: "/", component: TodayScreen }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/chat",
    component: ChatScreen,
    validateSearch: (s: Record<string, unknown>): { thread?: string; agent?: string } => ({ thread: str(s.thread), agent: str(s.agent) }),
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/inbox", component: InboxScreen }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/team",
    component: lazyRouteComponent(() => import("../screens/team.tsx"), "TeamScreen"),
    validateSearch: (s: Record<string, unknown>): { agent?: string; create?: boolean; view?: "chart" | "list" } => ({
      agent: str(s.agent),
      create: s.create === true || s.create === "true" ? true : undefined,
      view: s.view === "list" ? "list" : s.view === "chart" ? "chart" : undefined,
    }),
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/goals", component: GoalsScreen }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/runs",
    component: RunsScreen,
    validateSearch: (s: Record<string, unknown>): { task?: string; run?: string } => ({ task: str(s.task), run: str(s.run) }),
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/decisions", component: DecisionsScreen }),
  createRoute({ getParentRoute: () => rootRoute, path: "/skills", component: SkillsScreen }),
  createRoute({ getParentRoute: () => rootRoute, path: "/memory", component: MemoryScreen }),
  createRoute({ getParentRoute: () => rootRoute, path: "/routines", component: RoutinesScreen }),
  createRoute({ getParentRoute: () => rootRoute, path: "/logins", component: LoginsScreen }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/settings",
    component: lazyRouteComponent(() => import("../screens/settings.tsx"), "SettingsScreen"),
    validateSearch: (s: Record<string, unknown>): { tab?: string } => ({ tab: str(s.tab) }),
  }),
] as const;

export const routeTree = rootRoute.addChildren([...routes]);

export type HistoryKind = "browser" | "hash" | "memory";

export function createAppRouter(opts: { history?: HistoryKind | RouterHistory; initialPath?: string } = {}) {
  const h = opts.history ?? "browser";
  const history =
    typeof h !== "string"
      ? h
      : h === "memory"
        ? createMemoryHistory({ initialEntries: [opts.initialPath ?? "/"] })
        : h === "hash"
          ? createHashHistory()
          : createBrowserHistory();
  return createRouter({ routeTree, history, defaultPreload: "intent", scrollRestoration: true });
}

export type AppRouter = ReturnType<typeof createAppRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}
