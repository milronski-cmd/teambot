import { render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";
import { createDashboard } from "../src/app/dashboard.tsx";
import { createMockBackend, type MockBackendDeps } from "../src/mock/backend.ts";

/** Renders the whole dashboard on the in-memory mock backend at `path` (Dutch UI, memory history). */
export function renderApp(path: string, mockDeps: MockBackendDeps = {}) {
  const mock = createMockBackend(mockDeps);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: 0 } } });
  const dashboard = createDashboard({ api: mock.api, events: mock.events, history: "memory", initialPath: path, locale: "nl", demo: true, queryClient });
  const user = userEvent.setup();
  const view = render(<dashboard.App />);
  return { mock, dashboard, user, ...view };
}
