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
import { NotFound } from "../screens/not-found.tsx";

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

const rootRoute = createRootRoute({ component: AppShell, notFoundComponent: NotFound });

const routes = [
  createRoute({ getParentRoute: () => rootRoute, path: "/", component: TodayScreen }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/chat",
    component: lazyRouteComponent(() => import("../screens/chat.tsx"), "ChatScreen"),
    validateSearch: (s: Record<string, unknown>): { thread?: string; agent?: string } => ({ thread: str(s.thread), agent: str(s.agent) }),
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/inbox", component: lazyRouteComponent(() => import("../screens/inbox.tsx"), "InboxScreen") }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/team",
    component: lazyRouteComponent(() => import("../screens/team.tsx"), "TeamScreen"),
    validateSearch: (s: Record<string, unknown>): { agent?: string; create?: boolean; view?: "chart" | "list" | "teams" } => ({
      agent: str(s.agent),
      create: s.create === true || s.create === "true" ? true : undefined,
      view: s.view === "list" || s.view === "chart" || s.view === "teams" ? s.view : undefined,
    }),
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/goals", component: lazyRouteComponent(() => import("../screens/goals.tsx"), "GoalsScreen") }),
  createRoute({
    getParentRoute: () => rootRoute,
    path: "/runs",
    component: lazyRouteComponent(() => import("../screens/runs.tsx"), "RunsScreen"),
    validateSearch: (s: Record<string, unknown>): { task?: string; run?: string; view?: "tasks" | "runs" } => ({
      task: str(s.task),
      run: str(s.run),
      view: s.view === "runs" ? "runs" : s.view === "tasks" ? "tasks" : undefined,
    }),
  }),
  createRoute({ getParentRoute: () => rootRoute, path: "/decisions", component: lazyRouteComponent(() => import("../screens/decisions.tsx"), "DecisionsScreen") }),
  createRoute({ getParentRoute: () => rootRoute, path: "/skills", component: lazyRouteComponent(() => import("../screens/skills.tsx"), "SkillsScreen") }),
  createRoute({ getParentRoute: () => rootRoute, path: "/memory", component: lazyRouteComponent(() => import("../screens/memory.tsx"), "MemoryScreen") }),
  createRoute({ getParentRoute: () => rootRoute, path: "/routines", component: lazyRouteComponent(() => import("../screens/routines.tsx"), "RoutinesScreen") }),
  createRoute({ getParentRoute: () => rootRoute, path: "/computers", component: lazyRouteComponent(() => import("../screens/computers.tsx"), "ComputersScreen") }),
  createRoute({ getParentRoute: () => rootRoute, path: "/logins", component: lazyRouteComponent(() => import("../screens/logins.tsx"), "LoginsScreen") }),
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
