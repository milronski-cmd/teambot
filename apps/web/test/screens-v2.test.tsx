import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PairScreen } from "../src/app/pair-screen.tsx";
import { renderApp } from "./render-app.tsx";

describe("Noodknop", () => {
  it("stops everything after confirmation, shows what stopped and resumes from the banner", async () => {
    localStorage.removeItem("teambot.halted");
    const { user, mock } = renderApp("/");
    await user.click((await screen.findAllByRole("button", { name: "Alles stoppen" }))[0]!);
    const confirm = await screen.findByRole("dialog", { name: "Alles stoppen?" });
    await user.click(within(confirm).getByRole("button", { name: "Ja, stop alles" }));
    const done = await screen.findByRole("dialog", { name: "Alles staat stil" });
    expect(within(done).getByText(/taken gepauzeerd/)).toBeInTheDocument();
    expect(within(done).getByText("1 computer vrijgegeven")).toBeInTheDocument();
    await user.click(within(done).getAllByRole("button", { name: "Sluiten" })[0]!);
    const banner = await screen.findByText(/Alles staat stil sinds/);
    await expect(mock.api.call("submitTask", { body: { text: "x" } })).rejects.toMatchObject({ code: "halted" });
    await user.click(within(banner.closest("[role=status]") as HTMLElement).getByRole("button", { name: "Hervatten" }));
    await waitFor(() => expect(screen.queryByText(/Alles staat stil sinds/)).not.toBeInTheDocument());
    await expect(mock.api.call("submitTask", { body: { text: "x" } })).resolves.toMatchObject({ status: "queued" });
  });
});

describe("Waiting for you", () => {
  it("counts the open questions in the menu badge next to the approvals, like the Inbox and Today", async () => {
    const { mock } = renderApp("/");
    const pending = (await mock.api.call("approvals")).filter((a) => a.status === "pending").length;
    const questions = (await mock.api.call("today")).questions.length;
    expect(questions).toBeGreaterThan(0);
    const nav = await screen.findByRole("navigation", { name: "Hoofdmenu" });
    expect(await within(nav).findByLabelText(`${pending + questions} wachten op jou`)).toBeInTheDocument();
  });
});

describe("Planned follow-up", () => {
  it("shows the planned date of a queued follow-up check instead of 'in de wachtrij'", async () => {
    const { I18nProvider } = await import("../src/i18n/i18n.tsx");
    const { TaskStatusBadge } = await import("../src/components/common.tsx");
    const startAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
    render(
      <I18nProvider locale="nl">
        <TaskStatusBadge status="queued" startAt={startAt} />
        <TaskStatusBadge status="queued" />
      </I18nProvider>,
    );
    expect(screen.getByText(/^Gepland voor /)).toBeInTheDocument();
    expect(screen.getByText("In de wachtrij")).toBeInTheDocument();
  });
});

describe("Computers", () => {
  it("shows who waits for the PC, lets it go ahead and says the live view needs a server in demo mode", async () => {
    const { user, mock } = renderApp("/computers");
    expect(await screen.findByText("Eva wacht tot je even weg bent van je PC.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Mag nu (10 min)" }));
    expect(await screen.findByText(/Eva bedient je PC/)).toBeInTheDocument();
    expect((await mock.api.call("host")).state).toBe("in-use");
    await user.click(screen.getByRole("button", { name: "Stop" }));
    expect(await screen.findByText(/Gestopt; agents mogen je PC niet bedienen/)).toBeInTheDocument();
    await user.click((await screen.findAllByRole("button", { name: "Live meekijken" }))[0]!);
    expect(await screen.findByText("Live beeld is er alleen met een echte TeamBot-server.")).toBeInTheDocument();
  });
});

describe("Logins", () => {
  it("opens the login station and saves the session", async () => {
    const { user } = renderApp("/logins");
    const card = (await screen.findByRole("heading", { name: "WordPress warmtepomp-wijzer.nl" })).closest("article")!;
    await user.click(within(card as HTMLElement).getByRole("button", { name: "Opnieuw inloggen" }));
    const dialog = await screen.findByRole("dialog", { name: "Inloggen bij WordPress warmtepomp-wijzer.nl" });
    await user.click(within(dialog).getByRole("button", { name: "Ik ben ingelogd" }));
    expect(await screen.findByText("Sessie voor WordPress warmtepomp-wijzer.nl bewaard")).toBeInTheDocument();
  });

  it("adds a login with an API key whose secret is write-only", async () => {
    const { user, mock } = renderApp("/logins");
    await user.click(await screen.findByRole("button", { name: "Login toevoegen" }));
    const dialog = await screen.findByRole("dialog", { name: "Login toevoegen" });
    await user.type(within(dialog).getByLabelText("Naam"), "Ahrefs");
    await user.type(within(dialog).getByLabelText("Dienst"), "ahrefs");
    await user.selectOptions(within(dialog).getByLabelText("Soort"), "api-key");
    await user.click(within(dialog).getByRole("checkbox", { name: "Sven" }));
    await user.click(within(dialog).getByRole("button", { name: "Opslaan" }));
    const card = (await screen.findByRole("heading", { name: "Ahrefs" })).closest("article") as HTMLElement;
    await user.click(within(card).getByRole("button", { name: "Geheim instellen" }));
    const secret = await screen.findByRole("dialog", { name: "Geheim voor Ahrefs" });
    const field = within(secret).getByLabelText("API-sleutel");
    expect(field).toHaveAttribute("type", "password");
    await user.type(field, "sk-123");
    await user.click(within(secret).getByRole("button", { name: "Opslaan" }));
    expect(await screen.findByText("Geheim opgeslagen")).toBeInTheDocument();
    const saved = (await mock.api.call("logins")).find((l) => l.label === "Ahrefs");
    expect(saved).toMatchObject({ kind: "api-key", allowedAgentIds: ["agt_sven"] });
  });
});

describe("Runs v2", () => {
  it("answers the question of a waiting task with one of its options", async () => {
    const { user, mock } = renderApp("/runs?task=tsk_compet");
    expect(await screen.findByText("Tellen alleen Nederlandse aanbieders mee, of ook Belgische?", { selector: "h3" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Ook Belgische" }));
    expect(await screen.findByText("Antwoord verstuurd")).toBeInTheDocument();
    expect((await mock.api.call("getTask", { params: { id: "tsk_compet" } })).task.status).toBe("running");
  });

  it("lists every run, also chat turns, and shows the step log of a task", async () => {
    const { user } = renderApp("/runs?task=tsk_audit");
    expect(await screen.findByText("Stappen-log")).toBeInTheDocument();
    expect(screen.getByText(/Welke tien problemen kosten de meeste klikken/)).toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Alle runs" }));
    expect((await screen.findAllByText(/^Chat ·/)).length).toBeGreaterThan(0);
  });
});

describe("Geheugen v2", () => {
  it("undoes a whole night of consolidation at once", async () => {
    const { user } = renderApp("/memory");
    await user.click(await screen.findByRole("tab", { name: "Wijzigingen" }));
    await user.click(await screen.findByRole("button", { name: "Hele nacht ongedaan maken" }));
    expect(await screen.findByText("2 wijzigingen ongedaan gemaakt")).toBeInTheDocument();
  });

  it("widens a private fact to everyone", async () => {
    const { user, mock } = renderApp("/memory");
    const card = await screen.findByRole("article", { name: /Zoekvolume 'warmtepomp kopen': 2\.400/ });
    await user.click(within(card).getByRole("button", { name: "Bewerken" }));
    await user.selectOptions(within(card).getByLabelText("Voor wie"), "global");
    await user.click(within(card).getByRole("button", { name: "Opslaan" }));
    await waitFor(async () => expect((await mock.api.call("memoryItem", { params: { id: "mem_vol" } })).scope).toEqual({ level: "global" }));
  });

  it("remembers a fact the user adds", async () => {
    const { user, mock } = renderApp("/memory");
    await user.click(await screen.findByRole("button", { name: "Onthouden" }));
    const dialog = await screen.findByRole("dialog", { name: "Iets laten onthouden" });
    await user.type(within(dialog).getByLabelText("Inhoud"), "Offertes gaan altijd via Daan.");
    await user.click(within(dialog).getByRole("button", { name: "Opslaan" }));
    await waitFor(async () => expect((await mock.api.call("memorySearch", { body: { query: "via Daan" } }))[0]?.item).toMatchObject({ source: { kind: "user" }, confidence: 1 }));
  });
});

describe("Chat v2", () => {
  it("steers a reply while it is still streaming", async () => {
    const { user, mock } = renderApp("/chat", { streamDelayMs: 40 });
    const input = await screen.findByLabelText("Schrijf een bericht…");
    await user.type(input, "Wat kostte het vandaag?{Enter}");
    const steerInput = await screen.findByPlaceholderText("Bijsturen terwijl het antwoord loopt…");
    await user.type(steerInput, "alleen Sven{Enter}");
    expect(await screen.findByText("Doorgegeven; de agent neemt het mee in de volgende stap")).toBeInTheDocument();
    await mock.idle();
    expect(await within(screen.getByRole("log")).findByText(/Bijgestuurd: alleen Sven/)).toBeInTheDocument();
  });
});

describe("Instellingen v2", () => {
  it("closes the pairing code when the phone is paired", async () => {
    const { user, mock } = renderApp("/settings?tab=devices");
    await user.click(await screen.findByRole("button", { name: "Koppelcode maken" }));
    const code = (await screen.findByLabelText("Koppelcode")).textContent!.replace(/\s/g, "");
    await mock.api.call("pair", { body: { code, name: "Pixel", platform: "android" } });
    expect(await screen.findByText("Pixel is gekoppeld")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("img", { name: "QR-code om je telefoon te koppelen" })).not.toBeInTheDocument());
  });

  it("shows MCP servers with their state and signs in to one that needs it", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const { user } = renderApp("/settings?tab=mcp");
    expect(await screen.findByText("WordPress (warmtepomp-wijzer.nl)")).toBeInTheDocument();
    expect(screen.getByText("Inloggen nodig")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Inloggen" }));
    expect(open).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/github\.com\/login\/oauth/), "_blank", "noopener,noreferrer");
    open.mockRestore();
  });

  it("shows the latest eval report with its regressions", async () => {
    renderApp("/settings?tab=quality");
    expect(await screen.findByText("Achteruitgang sinds de vorige meting")).toBeInTheDocument();
    expect(screen.getByText("do-nothing")).toBeInTheDocument();
    expect(screen.getByText("46 van 48 cases geslaagd, 1 mislukt")).toBeInTheDocument();
  });

  it("checks the audit log on the server", async () => {
    renderApp("/settings?tab=security");
    expect(await screen.findByText("Logboek is aaneengesloten")).toBeInTheDocument();
  });

  it("shows the newest audit lines first and pages through older ones", async () => {
    const { user, mock, dashboard } = renderApp("/settings?tab=security");
    for (let i = 0; i < 120; i++) await mock.api.call("hostStop", {});
    await dashboard.queryClient.invalidateQueries();
    const more = await screen.findByRole("button", { name: /^Toon nog \d+ regels? \(\d+ ouder\)$/ });
    const table = screen.getAllByRole("table")[0]!;
    expect(within(table).getAllByRole("row")).toHaveLength(101);
    await user.click(more);
    await waitFor(() => expect(within(table).getAllByRole("row").length).toBeGreaterThan(121));
    expect(screen.queryByRole("button", { name: /^Toon nog/ })).not.toBeInTheDocument();
    expect(await screen.findByText("Logboek is aaneengesloten")).toBeInTheDocument();
  });

  it("adds a forbidden tool to the never-list", async () => {
    const { user, mock } = renderApp("/settings");
    await user.type(await screen.findByLabelText("Nooit toegestaan"), "browser.download");
    await user.click(screen.getByRole("button", { name: "Toevoegen" }));
    await waitFor(async () => expect((await mock.api.call("settings")).security.denyTools).toContain("browser.download"));
  });
});

describe("Doelen", () => {
  it("creates a goal with a KPI", async () => {
    const { user, mock } = renderApp("/goals");
    await user.click(await screen.findByRole("button", { name: "Nieuw doel" }));
    const dialog = await screen.findByRole("dialog", { name: "Nieuw doel" });
    await user.type(within(dialog).getByLabelText("Doel"), "Meer reviews");
    await user.click(within(dialog).getByRole("button", { name: "KPI toevoegen" }));
    await user.type(within(dialog).getByLabelText("Naam"), "Reviews per maand");
    await user.type(within(dialog).getByLabelText("Doelwaarde"), "20");
    await user.type(within(dialog).getByLabelText("Hoe gemeten"), "google:reviews 30d");
    await user.click(within(dialog).getByRole("button", { name: "Opslaan" }));
    expect(await screen.findByRole("article", { name: "Meer reviews" })).toBeInTheDocument();
    expect((await mock.api.call("listGoals")).find((g) => g.title === "Meer reviews")?.kpis[0]).toMatchObject({ target: 20, direction: "up" });
  });
});

describe("Team v2", () => {
  it("changes who an agent reports to and refuses loops", async () => {
    const { user, mock } = renderApp("/team?view=list&agent=agt_noor");
    const select = await screen.findByLabelText("Rapporteert aan");
    expect(within(select).queryByRole("option", { name: "Noor" })).not.toBeInTheDocument();
    await user.selectOptions(select, "agt_daan");
    await waitFor(async () => expect((await mock.api.call("getAgent", { params: { id: "agt_noor" } })).reportsTo).toBe("agt_daan"));
  });

  it("deletes an agent after confirmation", async () => {
    const { user, mock } = renderApp("/team?view=list&agent=agt_rik");
    await user.click(await screen.findByRole("button", { name: "Verwijderen" }));
    await user.click(within(await screen.findByRole("dialog", { name: "Rik verwijderen?" })).getByRole("button", { name: "Ja, verwijderen" }));
    expect(await screen.findByText("Rik verwijderd")).toBeInTheDocument();
    expect((await mock.api.call("listAgents")).some((a) => a.agent.id === "agt_rik")).toBe(false);
  });
});

describe("Koppelscherm", () => {
  it("pairs this browser with a code and reports success", async () => {
    const onPaired = vi.fn();
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify({ device: { id: "dev_x", name: "Browser", platform: "web", pairedAt: "2026-12-09T08:00:00.000Z", revoked: false, hasPush: false }, token: "tok" }), { status: 200 }),
    );
    const user = userEvent.setup();
    render(<PairScreen baseUrl="" onPaired={onPaired} fetch={fetch as unknown as typeof globalThis.fetch} />);
    await user.type(screen.getByLabelText("Koppelcode"), "abcd efgh");
    await user.click(screen.getByRole("button", { name: "Koppelen" }));
    await waitFor(() => expect(onPaired).toHaveBeenCalled());
    expect(localStorage.getItem("teambot.token")).toBe("tok");
    localStorage.removeItem("teambot.token");
  });

  it("shows why pairing failed", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: "invalid-code", message: "unknown or expired pairing code" }), { status: 401 }));
    const user = userEvent.setup();
    render(<PairScreen baseUrl="" onPaired={() => {}} fetch={fetch as unknown as typeof globalThis.fetch} />);
    await user.type(screen.getByLabelText("Koppelcode"), "ZZZZZZZZ");
    await user.click(screen.getByRole("button", { name: "Koppelen" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Koppelen mislukt: unknown or expired pairing code");
  });
});

describe("Chat cards from the engine", () => {
  it("shows a finished task and a task question as links and quick answers, not as raw data", async () => {
    const { user, mock } = renderApp("/chat?thread=thr_rik");
    const log = await screen.findByRole("log");
    const at = new Date().toISOString();
    mock.bus.publish({ type: "message.created", data: { id: "msg_result", threadId: "thr_rik", role: "agent", agentId: "agt_rik", text: "Klaar: titel gepubliceerd.", cards: [{ type: "task-result", data: { taskId: "tsk_compet", outcome: "succeeded" } }], at } });
    mock.bus.publish({ type: "message.created", data: { id: "msg_question", threadId: "thr_rik", role: "agent", agentId: "agt_rik", text: "Welke markt?", cards: [{ type: "task-question", data: { taskId: "tsk_compet", options: ["Alleen Nederland", "Ook België"] } }], at } });
    // The seeded thread already holds one engine question (msg_q1), so three task links in all.
    await waitFor(() => expect(within(log).getAllByRole("link", { name: "Bekijk de taak" })).toHaveLength(3));
    expect(within(log).getByText("Gelukt")).toBeInTheDocument();
    expect(within(log).queryByText("taskId")).not.toBeInTheDocument();
    await user.click(await within(log).findByRole("button", { name: "Ook België" }));
    await mock.idle();
    expect((await mock.api.call("getTask", { params: { id: "tsk_compet" } })).task.status).toBe("running");
  });
});

describe("Approval details", () => {
  it("shows the exact input of a gated tool call next to the gate's explanation", async () => {
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { ServicesContext } = await import("../src/api/hooks.ts");
    const { I18nProvider } = await import("../src/i18n/i18n.tsx");
    const { LiveReplies } = await import("../src/live/live-replies.ts");
    const { ApprovalItem } = await import("../src/components/approval.tsx");
    const { createMockBackend } = await import("../src/mock/backend.ts");
    const mock = createMockBackend();
    const approval = {
      id: "apr_gate", agentId: "agt_mila", kind: "tool-call" as const, title: "Mila wil site_publish gebruiken",
      explanation: "Volgens het beleid moet je dit eerst goedkeuren.", status: "pending" as const, createdAt: new Date().toISOString(),
      payload: { source: "tool-gate", toolId: "site_publish", input: { page: "/", title: "Zonnepanelen vergelijken | example.nl" } },
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ServicesContext.Provider value={{ api: mock.api, events: mock.events, replies: new LiveReplies(), demo: true, liveUrl: () => undefined }}>
          <I18nProvider locale="nl">
            <ApprovalItem approval={approval} />
          </I18nProvider>
        </ServicesContext.Provider>
      </QueryClientProvider>,
    );
    const details = screen.getByLabelText("Wat er precies gebeurt");
    expect(within(details).getByText("title")).toBeInTheDocument();
    expect(within(details).getByText("Zonnepanelen vergelijken | example.nl")).toBeInTheDocument();
  });

  it("shows the critic's verdict on the card, with its reason, in the inbox and on Today (compact)", async () => {
    const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
    const { ServicesContext } = await import("../src/api/hooks.ts");
    const { I18nProvider } = await import("../src/i18n/i18n.tsx");
    const { LiveReplies } = await import("../src/live/live-replies.ts");
    const { ApprovalItem } = await import("../src/components/approval.tsx");
    const { createMockBackend } = await import("../src/mock/backend.ts");
    const mock = createMockBackend();
    const reason = "Het effect is onzeker; meet over 28 dagen.";
    const approval = {
      id: "apr_critic", agentId: "agt_mila", kind: "tool-call" as const, title: "Mila wil de titel of beschrijving van example.nl/kosten wijzigen",
      explanation: `Mila wil de tool "site_update_page" uitvoeren (publiceren). Let op: de criticus twijfelt of deze wijziging nodig is. ${reason}`,
      status: "pending" as const, createdAt: new Date().toISOString(), payload: {}, critic: { necessity: "questionable" as const, reason },
    };
    render(
      <QueryClientProvider client={new QueryClient()}>
        <ServicesContext.Provider value={{ api: mock.api, events: mock.events, replies: new LiveReplies(), demo: true, liveUrl: () => undefined }}>
          <I18nProvider locale="nl">
            <ApprovalItem approval={approval} />
            <ApprovalItem approval={{ ...approval, id: "apr_critic_compact" }} compact />
          </I18nProvider>
        </ServicesContext.Provider>
      </QueryClientProvider>,
    );
    const badges = screen.getAllByText("Criticus: twijfelachtig");
    expect(badges).toHaveLength(2);
    expect(badges[0]).toHaveAttribute("title", reason);
  });
});
