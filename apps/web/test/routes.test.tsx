import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "./render-app.tsx";

const ROUTES: [path: string, heading: string, expectText: string | RegExp][] = [
  ["/inbox", "Inbox", /goedkeuring/],
  ["/goals", "Doelen", /Eigenaar:/],
  ["/skills", "Skills & kennis", /runs?$/],
  ["/routines", "Routines", /Elke werkdag om/],
  ["/logins", "Logins", "Inloggen nodig"],
  ["/settings", "Instellingen", "Taal"],
  ["/settings?tab=providers", "Instellingen", "Welk model voor welk werk"],
  ["/settings?tab=security", "Instellingen", "Logboek is aaneengesloten"],
  ["/team", "Team", "Organogram"],
  ["/team?view=teams", "Team", "Websites"],
  ["/computers", "Computers", "Jouw PC"],
  ["/decisions", "Beslissingen", "Spreekt je tegen"],
  ["/decisions?tab=changes", "Beslissingen", /Afgewezen door de drukte-rem|Wijzigingen/],
  ["/runs", "Taken", "Alle runs"],
  ["/memory", "Geheugen", "Onthouden"],
  ["/settings?tab=devices", "Instellingen", "Koppelcode maken"],
  ["/settings?tab=channels", "Instellingen", "Telegram aan"],
  ["/settings?tab=mcp", "Instellingen", "MCP-servers"],
  ["/settings?tab=quality", "Instellingen", /cases geslaagd/],
];

describe("every screen renders on the mock backend without load errors", () => {
  it.each(ROUTES)("%s", async (path, heading, text) => {
    renderApp(path);
    expect(await screen.findByRole("heading", { level: 1, name: heading })).toBeInTheDocument();
    expect((await screen.findAllByText(text)).length).toBeGreaterThan(0);
    expect(screen.queryByText("Dit kon niet worden geladen.")).not.toBeInTheDocument();
  });
});

describe("theme and language", () => {
  it("switches to English and dark mode from the sidebar", async () => {
    const { user } = renderApp("/");
    const nav = await screen.findByRole("navigation", { name: "Hoofdmenu" });
    await user.click(within(document.body).getByRole("button", { name: "Switch to English" }));
    expect(await within(nav).findByText("Decisions")).toBeInTheDocument();
    expect(document.documentElement.lang).toBe("en");
    await user.click(screen.getByRole("button", { name: "Dark theme" }));
    await waitFor(() => expect(document.documentElement).toHaveClass("dark"));
  });
});
