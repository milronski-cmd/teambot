import type { ChangeProposal, Locale } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { createChangeLedger, type ChangeLedgerDeps } from "../src/index.ts";
import { bus, ev, FakeAgents, FakeMemory, FakeScheduler, FakeTasks, makeAgent, TestClock } from "./fakes.ts";

const change: ChangeProposal = {
  resource: "site:example.nl/page:/kopen",
  kind: "page-meta",
  problem: "CTR van /kopen is 1,2% op positie 3",
  evidence: [ev("CTR /kopen (28 dagen)", "1,2%", { title: "Google Search Console", ref: "gsc" })],
  expectedEffect: "CTR naar minstens 3%",
  metric: "gsc:ctr page=/kopen 28d",
  measureAfterDays: 28,
  rollbackPlan: "Zet de oude title terug",
};

describe("change ledger texts in Settings.locale", () => {
  it("a lesson that cannot be stored is reported in the person's language", async () => {
    let locale: Locale = "nl";
    const clock = new TestClock();
    const { db, events } = bus(clock);
    const memory = new FakeMemory();
    memory.write = () => {
      throw new Error("memory is full");
    };
    const ledger = createChangeLedger({
      db,
      events,
      createTask: new FakeTasks().submit,
      scheduler: new FakeScheduler(),
      memory,
      agents: new FakeAgents(makeAgent({ teamId: "tem_seo" })),
      necessityCheck: async () => ({ necessity: "needed", reason: "CTR is laag" }),
      now: clock.now,
      locale: () => locale,
    } as ChangeLedgerDeps);
    const warnings = () => events.since(0).flatMap((e) => (e.type === "system" ? [(e.data as { message: string }).message] : []));

    const first = await ledger.propose("agt_seo", change);
    ledger.markApplied(first.id, 1.2);
    clock.advanceDays(28);
    await ledger.evaluate(first.id, 3.4, { evidence: [ev("CTR /kopen", "3,4%", { at: clock.now().toISOString() })] });
    expect(warnings().at(-1)).toBe(`De les uit wijziging ${first.id} kon niet in het geheugen worden bewaard (memory is full).`);

    locale = "en";
    const second = await ledger.propose("agt_seo", { ...change, resource: "site:example.nl/page:/huren" });
    ledger.markApplied(second.id, 1.2);
    clock.advanceDays(28);
    await ledger.evaluate(second.id, 3.4, { evidence: [ev("CTR /huren", "3,4%", { at: clock.now().toISOString() })] });
    expect(warnings().at(-1)).toBe(`The lesson from change ${second.id} could not be stored in memory (memory is full).`);
  });
});
