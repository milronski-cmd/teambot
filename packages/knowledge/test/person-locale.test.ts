import { describe, expect, it } from "vitest";
import type { ChatMessage, Locale, Run } from "@teambot/contracts";
import { agent, fakeAgents, fakeEvents, fakeMemory, setup } from "./helpers.ts";

const run: Run = {
  id: "run_1",
  agentId: "agt_seo",
  model: "fake:cheap",
  status: "failed",
  skillsLoaded: [],
  usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 },
  startedAt: "2026-12-08T17:00:00.000Z",
  endedAt: "2026-12-08T17:01:00.000Z",
};
const said = (role: ChatMessage["role"], text: string): ChatMessage => ({ role, parts: [{ type: "text", text }] });
const transcript = [said("user", "Werk de titels bij."), said("assistant", "Gedaan."), said("user", "Kijk altijd eerst naar de rusttijd voordat je een titel wijzigt.")];
const lesson = { kind: "lesson", title: "Rusttijd eerst", diff: "Controleer de rusttijd voor een titelwijziging.", rationale: "Correctie van de gebruiker.", evidence: "Kijk altijd eerst naar de rusttijd" };

async function warningIn(locale: Locale): Promise<string[]> {
  const events = fakeEvents();
  const mem = fakeMemory();
  mem.memory.write = () => {
    throw new Error("disk full");
  };
  const seo = agent("agt_seo", "SEO specialist", "", { language: "en" });
  seo.access.policy.internal = "always";
  const { svc } = setup({ handler: () => ({ proposals: [lesson] }), events: events.bus, memory: mem.memory, agents: fakeAgents([seo]), locale: () => locale });
  await svc.reflect(run, transcript);
  return events.of("system").map((e) => (e.data as { message: string }).message);
}

describe("knowledge warnings in Settings.locale", () => {
  it("a lesson that memory cannot take is reported in the person's language, not the agent's", async () => {
    expect(await warningIn("nl")).toEqual([expect.stringMatching(/^Leervoorstel \S+ \(lesson\) kon niet worden geactiveerd: disk full$/)]);
    expect(await warningIn("en")).toEqual([expect.stringMatching(/^Learning proposal \S+ \(lesson\) could not be activated: disk full$/)]);
  });
});
