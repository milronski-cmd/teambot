import type { Locale } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { setup } from "./gate-fixtures.ts";

describe("tool gate: kill switch messages in Settings.locale", () => {
  it("the stop and the release are written in the person's language, read when they happen", () => {
    let locale: Locale = "nl";
    const { gate, seen } = setup({ extra: { locale: () => locale } });
    gate.stopAll({ reason: "dashboard" });
    gate.resumeAll();
    locale = "en";
    gate.stopAll({ reason: "dashboard" });
    const messages = seen.filter((e) => e.type === "system").map((e) => (e.data as { message: string }).message);
    expect(messages).toEqual([
      "Toolaanroepen staan stil. Lopende aanroepen gestopt: 0. Goedkeuringsverzoeken ingetrokken: 0. Nieuwe aanroepen wachten tot je hervat.",
      "De agents mogen weer werken: toolaanroepen zijn weer toegestaan.",
      "Tool calls are halted. Running calls stopped: 0. Approval requests withdrawn: 0. New calls wait until you resume.",
    ]);
  });
});
