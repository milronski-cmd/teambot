import { describe, expect, it } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient } from "@tanstack/react-query";
import type { LocalEmbeddingStatus } from "@teambot/contracts";
import { createApiClient, type Transport } from "../src/api/client.ts";
import { createDashboard } from "../src/app/dashboard.tsx";
import { translate } from "../src/i18n/i18n.tsx";
import { createMockBackend } from "../src/mock/backend.ts";
import { renderApp } from "./render-app.tsx";

const SWITCH = "Zoekmodel downloaden toestaan";

function renderWith(wrap: (mock: ReturnType<typeof createMockBackend>) => Transport) {
  const mock = createMockBackend();
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: 0 } } });
  const dashboard = createDashboard({ api: createApiClient({ transport: wrap(mock) }), events: mock.events, history: "memory", initialPath: "/settings?tab=providers", locale: "nl", demo: true, queryClient });
  const user = userEvent.setup();
  render(<dashboard.App />);
  return { mock, user };
}

describe("Instellingen › Modellen › Lokaal zoekmodel", () => {
  it("is off by default, says in one sentence what is downloaded from where and how big, and that search uses keywords", async () => {
    renderApp("/settings?tab=providers");
    const toggle = await screen.findByRole("switch", { name: SWITCH });
    expect(toggle).not.toBeChecked();
    expect(
      await screen.findByText("Downloadt één keer het zoekmodel voor skills en geheugen (multilingual-e5-small, ongeveer 130 MB) van Hugging Face (huggingface.co); er gaan geen gegevens van jou naartoe."),
    ).toBeInTheDocument();
    expect(screen.getByText("Niet gedownload")).toBeInTheDocument();
    expect(screen.getByText("Zonder dit model zoeken skills en geheugen op trefwoorden.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Nu downloaden" })).not.toBeInTheDocument();
  });

  it("turned on, saves the setting and shows the download until the model is on this PC", async () => {
    const { user, mock } = renderApp("/settings?tab=providers", { downloadStepMs: 150 });
    await user.click(await screen.findByRole("switch", { name: SWITCH }));
    await waitFor(async () => expect((await mock.api.call("settings")).embeddings.allowModelDownload).toBe(true));
    expect(await screen.findByText("Wordt gedownload")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Voortgang van de download" })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText("Staat op deze pc")).toBeInTheDocument(), { timeout: 4000 });
    expect(screen.queryByText("Zonder dit model zoeken skills en geheugen op trefwoorden.")).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: SWITCH })).toBeChecked();
  });

  it("shows a failed download with its reason and retries it", async () => {
    const failed: LocalEmbeddingStatus = { model: "transformers:Xenova/multilingual-e5-small", inUse: true, allowDownload: true, state: "failed", error: "getaddrinfo ENOTFOUND huggingface.co", source: "huggingface.co", sizeMb: 130 };
    const retries: string[] = [];
    const { user } = renderWith((mock) => async (req) => {
      if (req.key === "embeddingModel") return failed;
      if (req.key === "downloadEmbeddingModel") {
        retries.push(req.key);
        return { ...failed, state: "downloading", error: undefined };
      }
      return mock.transport(req);
    });
    expect(await screen.findByText("Downloaden mislukt")).toBeInTheDocument();
    expect(screen.getByText("Reden: getaddrinfo ENOTFOUND huggingface.co")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Opnieuw proberen" }));
    expect(retries).toEqual(["downloadEmbeddingModel"]);
  });

  it("has the same explanation in English", () => {
    expect(translate("en", "localModel.hint", { model: "multilingual-e5-small", size: 130, source: "huggingface.co" })).toBe(
      "Downloads the search model for skills and memory (multilingual-e5-small, about 130 MB) once from Hugging Face (huggingface.co); none of your data goes there.",
    );
    expect(translate("en", "localModel.allow")).toBe("Allow downloading the search model");
  });
});
