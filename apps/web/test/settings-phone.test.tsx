import { describe, expect, it } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import { renderApp } from "./render-app.tsx";

describe("Instellingen › Apparaten: netwerktoegang", () => {
  it("says on the pairing panel that the iPhone cannot reach the PC while network access is off, and turns it on", async () => {
    const { user, mock } = renderApp("/settings?tab=devices");
    const toggle = await screen.findByRole("switch", { name: "Bereikbaar voor je iPhone" });
    expect(toggle).not.toBeChecked();
    expect(screen.getByText("Windows vraagt om toestemming")).toBeInTheDocument();
    expect(screen.getByText(/kies dan alleen Privénetwerken/i)).toBeInTheDocument();
    const note = screen.getByText(/Netwerktoegang staat uit: je iPhone kan je pc niet bereiken/);
    await user.click(within(note.closest("[role=status]") as HTMLElement).getByRole("button", { name: "Netwerktoegang aanzetten" }));
    await waitFor(async () => expect((await mock.api.call("settings")).network.enabled).toBe(true));
    expect(await screen.findByText("192.168.1.20:4848")).toBeInTheDocument();
    expect(screen.getByText("100.101.102.103:4848")).toBeInTheDocument();
    expect(screen.getAllByText("Luistert")).toHaveLength(2);
    await waitFor(() => expect(screen.queryByText(/Netwerktoegang staat uit/)).not.toBeInTheDocument());
    expect(screen.getByRole("switch", { name: "Bereikbaar voor je iPhone" })).toBeChecked();
  });

  it("shows the PC's addresses next to the pairing code, the same ones the QR code carries", async () => {
    const { user, mock } = renderApp("/settings?tab=devices");
    await user.click(await screen.findByRole("switch", { name: "Bereikbaar voor je iPhone" }));
    await screen.findByText("192.168.1.20:4848");
    await user.click(screen.getByRole("button", { name: "Koppelcode maken" }));
    expect(await screen.findByRole("img", { name: "QR-code om je telefoon te koppelen" })).toBeInTheDocument();
    expect(screen.getByText("192.168.1.20:4848 · 100.101.102.103:4848")).toBeInTheDocument();
    const code = await mock.api.call("pairingCode", { body: { purpose: "device" } });
    expect(new URL(code.qrPayload).searchParams.getAll("host")).toEqual(code.hosts);
  });
});
