import { systemClock, type Locale } from "@teambot/contracts";
import { RunStore } from "../src/run-store.ts";
import { describe, expect, it } from "vitest";
import { callTool, harness, makeAgent, makeTask, modelError, tool } from "./fakes.ts";

/** What the engine writes for the person (run errors, closing reports, warnings) follows Settings.locale. */
describe("engine texts in Settings.locale", () => {
  it("a run without a usable model fails in Dutch, and the getter is read when the text is written", async () => {
    let locale: Locale = "nl";
    const h = harness([], { locale: () => locale });
    const cli = makeAgent({ model: { primary: "cli:fake" } });
    const nl = await h.runtime.run({ agent: cli, input: "x", task: makeTask() });
    expect(nl.error).toBe("Er is geen driver geïnstalleerd voor cli:fake");
    expect(nl.report?.summary).toBe("De run is mislukt: Er is geen driver geïnstalleerd voor cli:fake");
    locale = "en";
    const en = await h.runtime.run({ agent: cli, input: "x", task: makeTask() });
    expect(en.error).toBe("No driver is installed for cli:fake");
  });

  it("a model pause names the model and why, without the gateway's English", async () => {
    const paused = modelError("paused-for-model", { model: "openai:gpt-x", reason: "rate-limit", retryAt: "2026-12-09T10:00:00.000Z" });
    const run = await harness([paused], { locale: () => "nl" }).runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    expect(run.status).toBe("paused");
    expect(run.report).toMatchObject({ reason: "paused-for-model", retryAt: "2026-12-09T10:00:00.000Z" });
    expect(run.report?.summary).toBe("Gepauzeerd: er is nu geen geschikt model beschikbaar. openai:gpt-x is niet bruikbaar (te veel verzoeken) en terugvallen zou een zwakker model betekenen.");
    expect(run.error).not.toMatch(/unavailable|Paused/);
  });

  it("no model in the chain: each candidate with the reason in Dutch", async () => {
    const err = modelError("model-unavailable", { role: "act", failures: [{ model: "anthropic:x", kind: "no-key", message: "missing" }, { model: "openai:y", kind: "server", message: "HTTP 502" }] });
    const run = await harness([err], { locale: () => "nl" }).runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    expect(run.status).toBe("failed");
    expect(run.error).toBe("Er is geen model beschikbaar voor de rol act: anthropic:x (geen API-sleutel), openai:y (serverfout: HTTP 502)");
  });

  it("budget, loop and stop texts are Dutch", async () => {
    const budget = { record: () => {}, allow: () => false, spent: () => 0, usage: () => ({ usd: 0, tokens: 0, subscriptionTokens: 0, turns: 0 }) };
    const paused = await harness([], { budget, locale: () => "nl" }).runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    expect(paused.report?.summary).toBe("De budgetgrens van deze agent is bereikt; de run is gepauzeerd.");

    const h = harness([callTool("check", { a: 1 }), callTool("check", { a: 1 }), callTool("check", { a: 1 }), callTool("check", { a: 1 })], { locale: () => "nl" });
    h.gate.register(tool("check"), async () => ({ same: true }));
    const looped = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    expect(looped.status).toBe("stopped");
    expect(looped.error).toMatch(/^Gestopt: check is \d+ keer met dezelfde invoer aangeroepen/);
  });

  it("recover() writes the interruption in Dutch", async () => {
    const h = harness([], { locale: () => "nl" });
    const done = await h.runtime.run({ agent: makeAgent(), input: "x", task: makeTask() });
    new RunStore(h.db, systemClock).putRun({ ...done, id: "run_hanging", status: "running" });
    const [recovered] = harness([], { db: h.db, bus: h.bus, locale: () => "nl" }).runtime.recover();
    expect(recovered).toMatchObject({ id: "run_hanging", status: "failed", error: "Onderbroken: TeamBot stopte terwijl deze run bezig was." });
  });
});
