import { describe, expect, it } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";
import { ApiError, createApiClient, type Transport } from "../src/api/client.ts";
import { createDashboard } from "../src/app/dashboard.tsx";
import { createMockBackend } from "../src/mock/backend.ts";
import { renderApp } from "./render-app.tsx";

describe("Vandaag", () => {
  it("shows what waits for you and approves from the overview", async () => {
    const { user, mock } = renderApp("/");
    const item = await screen.findByRole("article", { name: "Herschreven pagina /warmtepomp-kopen publiceren" });
    await user.click(within(item).getByRole("button", { name: "Goedkeuren" }));
    expect(await screen.findByText("Goedgekeurd")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("article", { name: "Herschreven pagina /warmtepomp-kopen publiceren" })).not.toBeInTheDocument());
    const decided = await mock.api.call("approvals", { query: { status: "decided" } });
    expect(decided.find((a) => a.id === "apr_publish")).toMatchObject({ status: "approved", scope: "once", decidedVia: "dashboard" });
    expect((await mock.api.call("approvals")).some((a) => a.id === "apr_publish")).toBe(false);
  });

  it("reports results where doing nothing was the right answer", async () => {
    renderApp("/");
    expect((await screen.findAllByText("Niets nodig")).length).toBeGreaterThan(0);
  });
});

describe("Chat", () => {
  it("sends a message and shows the streamed reply with a table card", async () => {
    const { user, mock } = renderApp("/chat");
    const input = await screen.findByLabelText("Schrijf een bericht…");
    await user.type(input, "Wat kostte het vandaag?{Enter}");
    const log = screen.getByRole("log");
    expect(await within(log).findByText("Wat kostte het vandaag?")).toBeInTheDocument();
    await mock.idle();
    expect(await within(log).findByRole("table")).toBeInTheDocument();
    expect(input).toHaveValue("");
  });
});

describe("Opdrachtbalk", () => {
  it("opens with Ctrl+K and navigates by keyboard", async () => {
    const { user } = renderApp("/");
    await screen.findByRole("heading", { level: 1 });
    await user.keyboard("{Control>}k{/Control}");
    const box = await screen.findByPlaceholderText("Vraag iets, start een taak of ga naar…");
    await user.type(box, "Beslissingen");
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("heading", { level: 1, name: "Beslissingen" })).toBeInTheDocument();
  });

  it("asks the chief of staff when nothing else matches", async () => {
    const { user } = renderApp("/");
    await screen.findByRole("heading", { level: 1 });
    await user.keyboard("{Control>}k{/Control}");
    await user.type(await screen.findByPlaceholderText("Vraag iets, start een taak of ga naar…"), "Hoe staan de leads ervoor?");
    await user.keyboard("{Enter}");
    const log = await screen.findByRole("log");
    expect(await within(log).findByText("Hoe staan de leads ervoor?")).toBeInTheDocument();
  });
});

describe("Beslissingen", () => {
  it("marks proposals that contradict you and shows the critic", async () => {
    renderApp("/decisions");
    expect((await screen.findAllByText("Spreekt je tegen")).length).toBeGreaterThanOrEqual(2);
    expect((await screen.findAllByText("Tegenspraak")).length).toBeGreaterThan(0);
  });
});

describe("Geheugen", () => {
  it("shows the source of a fact and forgets it for good after confirmation (no undo, as in the engine)", async () => {
    const { user } = renderApp("/memory");
    const card = await screen.findByRole("article", { name: /Zoekvolume 'warmtepomp kopen': 2\.400/ });
    expect(within(card).getByText(/DataForSEO/)).toBeInTheDocument();
    await user.click(within(card).getByRole("button", { name: "Vergeten" }));
    const dialog = await screen.findByRole("dialog", { name: "Dit vergeten?" });
    await user.click(within(dialog).getByRole("button", { name: "Vergeten" }));
    await waitFor(() => expect(screen.queryByRole("article", { name: /Zoekvolume 'warmtepomp kopen': 2\.400/ })).not.toBeInTheDocument());

    await user.click(screen.getByRole("tab", { name: "Wijzigingen" }));
    const row = (await screen.findByText("Gewist op jouw verzoek; de tekst is niet bewaard.")).closest("li")!;
    expect(within(row).queryByRole("button", { name: "Ongedaan maken" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Zoekvolume 'warmtepomp kopen': 2\.400/)).not.toBeInTheDocument();
  });

  it("undoes an edit from the journal", async () => {
    const { user } = renderApp("/memory");
    await screen.findByRole("article", { name: /Zoekvolume 'warmtepomp kopen': 2\.400/ });
    await user.click(screen.getByRole("tab", { name: "Wijzigingen" }));
    const undo = (await screen.findAllByRole("button", { name: "Ongedaan maken" }))[0]!;
    await user.click(undo);
    expect(await screen.findByText("Ongedaan gemaakt")).toBeInTheDocument();
  });
});

describe("Team", () => {
  it("creates an agent from a plain description", async () => {
    const { user, mock } = renderApp("/team?view=list");
    await screen.findByRole("table");
    await user.click(screen.getByRole("button", { name: "Nieuwe agent" }));
    await user.type(await screen.findByLabelText("Wat moet deze agent doen?"), "Houdt elke week de reviews van mijn webshops bij.");
    await user.click(screen.getByRole("button", { name: "Maak voorstel" }));
    const name = await screen.findByLabelText("Naam");
    await user.clear(name);
    await user.type(name, "Fenna");
    await user.click(screen.getByRole("button", { name: "Agent aanmaken" }));
    expect(await screen.findByText("Fenna is toegevoegd aan je team")).toBeInTheDocument();
    const agents = await mock.api.call("listAgents");
    expect(agents.some((a) => a.agent.name === "Fenna")).toBe(true);
  });
});

describe("Instellingen", () => {
  it("creates a pairing code with a QR code", async () => {
    const { user } = renderApp("/settings?tab=devices");
    await user.click(await screen.findByRole("button", { name: "Koppelcode maken" }));
    expect(await screen.findByRole("img", { name: "QR-code om je telefoon te koppelen" })).toBeInTheDocument();
    expect(screen.getByLabelText("Koppelcode").textContent).toMatch(/^[A-Z2-9]{4} [A-Z2-9]{4}$/);
    expect(screen.getByRole("timer")).toHaveTextContent(/Verloopt over [45]:\d\d/);
  });
});

describe("Runs", () => {
  it("plays back a run step by step with the skills from the trace", async () => {
    const { user } = renderApp("/runs?task=tsk_audit");
    await screen.findByRole("heading", { level: 2 });
    const slider = await screen.findByRole("slider", { name: "Stap" });
    await user.click(screen.getByRole("button", { name: "Vorige stap" }));
    expect(Number((slider as HTMLInputElement).value)).toBe(Number((slider as HTMLInputElement).max) - 1);
    expect(screen.getByText("Skills gebruikt:")).toBeInTheDocument();
  });
});

describe("Inbox", () => {
  it("shows recently handled approvals, which the engine only sends for ?status=decided", async () => {
    const base = { agentId: "agt_noor", kind: "tool-call" as const, explanation: "", payload: {}, createdAt: "2026-12-09T08:00:00.000Z" };
    const open = { ...base, id: "apr_open", title: "Pagina /a publiceren", status: "pending" as const };
    const done = { ...base, id: "apr_done", title: "Pagina /b publiceren", status: "denied" as const, decidedVia: "phone" as const, decidedAt: "2026-12-09T09:00:00.000Z" };
    const asked: (string | undefined)[] = [];
    renderWith("/inbox", (mock) => async (req) => {
      if (req.key !== "approvals") return mock.transport(req);
      asked.push(req.query?.status);
      return req.query?.status === "decided" ? [done] : [open];
    });
    expect(await screen.findByRole("heading", { name: "Recent afgehandeld" })).toBeInTheDocument();
    expect(await screen.findByText("Pagina /b publiceren")).toBeInTheDocument();
    expect(screen.getByText("Pagina /a publiceren")).toBeInTheDocument();
    expect(asked).toContain("decided");
  });
});

describe("Taal", () => {
  function renderEngine(path: string, mock: ReturnType<typeof createMockBackend>) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: 0 } } });
    const dashboard = createDashboard({ api: mock.api, events: mock.events, history: "memory", initialPath: path, locale: "nl", demo: false, queryClient });
    const user = userEvent.setup();
    render(<dashboard.App />);
    return { user };
  }

  it("shows the dashboard in Settings.locale, the language the engine writes in", async () => {
    const mock = createMockBackend();
    await mock.api.call("saveSettings", { body: { ...(await mock.api.call("settings")), locale: "en" } });
    renderEngine("/", mock);
    expect(await screen.findByRole("button", { name: "Schakel naar Nederlands" })).toBeInTheDocument();
  });

  it("follows Settings.theme and saves a theme switch from the sidebar, so the desktop window opens in it", async () => {
    const mock = createMockBackend();
    await mock.api.call("saveSettings", { body: { ...(await mock.api.call("settings")), theme: "dark" } });
    const { user } = renderEngine("/", mock);
    await waitFor(() => expect(document.documentElement.classList.contains("dark")).toBe(true));
    await user.click(await screen.findByRole("button", { name: "Licht thema" }));
    await waitFor(() => expect(document.documentElement.classList.contains("dark")).toBe(false));
    await waitFor(async () => expect((await mock.api.call("settings")).theme).toBe("light"));
  });

  it("saves a language switch from the sidebar as Settings.locale", async () => {
    const mock = createMockBackend();
    const { user } = renderEngine("/", mock);
    await user.click(await screen.findByRole("button", { name: "Switch to English" }));
    expect(await screen.findByRole("button", { name: "Schakel naar Nederlands" })).toBeInTheDocument();
    await waitFor(async () => expect((await mock.api.call("settings")).locale).toBe("en"));
  });
});

describe("Niet gevonden", () => {
  it("shows a calm not-found page", async () => {
    renderApp("/bestaat-niet");
    expect(await screen.findByText("Deze pagina bestaat niet")).toBeInTheDocument();
  });
});

function renderWith(path: string, wrap: (mock: ReturnType<typeof createMockBackend>) => Transport) {
  const mock = createMockBackend();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: 0 } } });
  const api = createApiClient({ transport: wrap(mock) });
  const dashboard = createDashboard({ api, events: mock.events, history: "memory", initialPath: path, locale: "nl", demo: true, queryClient });
  const user = userEvent.setup();
  render(<dashboard.App />);
  return { mock, user };
}

describe("Foutafhandeling", () => {
  it("does not claim the inbox is empty when part of it failed to load", async () => {
    renderWith("/inbox", (mock) => async (req) => {
      if (req.key === "learning") throw new ApiError(req.key, "http", 500, "kapot");
      return mock.transport(req);
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("kapot");
    expect(screen.queryByText("Inbox is leeg")).not.toBeInTheDocument();
  });

  it("keeps the typed message when sending fails", async () => {
    const { user } = renderWith("/chat", (mock) => async (req) => {
      if (req.key === "chat") throw new ApiError(req.key, "network", 0, "offline");
      return mock.transport(req);
    });
    const input = await screen.findByLabelText("Schrijf een bericht…");
    await user.type(input, "Belangrijke vraag{Enter}");
    expect(await screen.findByText("Bericht niet verstuurd")).toBeInTheDocument();
    await waitFor(() => expect(input).toHaveValue("Belangrijke vraag"));
  });

  it("does not undo one setting with the next quick change", async () => {
    const { user, mock } = renderWith("/settings", (mock) => async (req) => {
      if (req.key === "saveSettings" || req.key === "settings") await new Promise((r) => setTimeout(r, 40));
      return mock.transport(req);
    });
    await user.click(await screen.findByRole("switch", { name: "Meldingen op je telefoon" }));
    await user.click(screen.getByRole("radio", { name: "Donker" }));
    await waitFor(async () => expect(await mock.api.call("settings")).toMatchObject({ theme: "dark", notifications: { phone: false } }));
  });
});
