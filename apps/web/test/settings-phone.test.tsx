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

describe("Instellingen › Apparaten: pushmeldingen", () => {
  it("saves the Apple ids, puts the .p8 key in the vault without showing it, and sends a test notification", async () => {
    const { user, mock } = renderApp("/settings?tab=devices");
    const test = await screen.findByRole("button", { name: "Testmelding sturen" });
    expect(test).toBeDisabled();
    expect(screen.getByText("Nog geen sleutel")).toBeInTheDocument();
    expect(screen.getByLabelText("Bundle-id van de app")).toHaveValue("app.teambot.companion");

    await user.type(screen.getByLabelText("Key ID"), "abc123defg");
    await user.type(screen.getByLabelText("Team ID"), "TEAM12");
    expect(screen.getByText(/zijn elk 10 tekens/)).toBeInTheDocument();
    const save = within(screen.getByLabelText("Key ID").closest("form")!).getByRole("button", { name: "Opslaan" });
    expect(save).toBeDisabled();
    await user.type(screen.getByLabelText("Team ID"), "3456");
    await user.click(save);
    await waitFor(async () => expect((await mock.api.call("settings")).push.apns).toEqual({ keyId: "ABC123DEFG", teamId: "TEAM123456", bundleId: "app.teambot.companion", hasKey: false }));

    const pem = "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg\n-----END PRIVATE KEY-----\n";
    await user.upload(screen.getByLabelText("Sleutel kiezen…"), new File([pem], "AuthKey_ABC123DEFG.p8", { type: "application/octet-stream" }));
    expect(await screen.findByText("In de kluis")).toBeInTheDocument();
    expect(document.body.textContent).not.toContain("MIGHAgEA");
    expect(JSON.stringify(await mock.api.call("settings"))).not.toContain("PRIVATE KEY");

    await waitFor(() => expect(screen.getByRole("button", { name: "Testmelding sturen" })).toBeEnabled());
    await user.click(screen.getByRole("button", { name: "Testmelding sturen" }));
    const results = await screen.findByRole("list", { name: "Resultaat van de testmelding" });
    expect(within(results).getByText("iPhone")).toBeInTheDocument();
    expect(within(results).getByText("Verstuurd")).toBeInTheDocument();
  });
});

