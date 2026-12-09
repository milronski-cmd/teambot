import { describe, expect, it } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";
import { createApiClient } from "../src/api/client.ts";
import { createDashboard } from "../src/app/dashboard.tsx";
import { createMockBackend } from "../src/mock/backend.ts";
import { renderApp } from "./render-app.tsx";

describe("Instellingen › Algemeen: licenties", () => {
  it("opens TeamBot's licence and the third-party licences the installed app carries", async () => {
    const { user } = renderApp("/settings");
    await user.click(await screen.findByRole("button", { name: "Licenties bekijken" }));
    const sheet = await screen.findByRole("dialog", { name: "Licenties" });
    expect(await within(sheet).findByText(/react@19\.3\.1 MIT \[dashboard\]/)).toBeInTheDocument();
    expect(within(sheet).getByText(/Copyright 2026 TeamBot contributors/)).toBeInTheDocument();
    expect(within(sheet).getByText(/LICENSE\.electron\.txt en LICENSES\.chromium\.html/)).toBeInTheDocument();
  });

  it("says the third-party list comes with the installed app when the engine runs from the source code", async () => {
    const mock = createMockBackend();
    const api = createApiClient({
      transport: async (req) => (req.key === "licenses" ? { teambot: "Apache License", thirdParty: null } : mock.transport(req)),
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: 0 } } });
    const dashboard = createDashboard({ api, events: mock.events, history: "memory", initialPath: "/settings", locale: "nl", demo: true, queryClient });
    const user = userEvent.setup();
    render(<dashboard.App />);
    await user.click(await screen.findByRole("button", { name: "Licenties bekijken" }));
    const sheet = await screen.findByRole("dialog", { name: "Licenties" });
    expect(await within(sheet).findByText(/hoort bij de geïnstalleerde app/)).toBeInTheDocument();
    expect(within(sheet).getByText("Apache License")).toBeInTheDocument();
  });
});
