import type { GenerateChunk, GenerateRequest, ModelGateway, ModelRef, ProposalInput } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { createChangeLedger, createDecisionCouncil } from "../src/index.ts";
import { bus, ev, FakeAgents, FakeApprovals, FakeTasks, makeAgent, TestClock } from "./fakes.ts";

/**
 * Live check of the council prompts against a local OpenAI-compatible model (llama.cpp, LM Studio, Ollama's /v1).
 * Runs only when one answers on LIVE_MODEL_URL (default http://127.0.0.1:18434/v1, key in
 * LIVE_MODEL_API_KEY when the server needs one); otherwise it is skipped. Loopback only, never a paid API.
 */
const BASE = (process.env["LIVE_MODEL_URL"] ?? "http://127.0.0.1:18434/v1").replace(/\/+$/, "");
const KEY = process.env["LIVE_MODEL_API_KEY"];
const headers: Record<string, string> = { "content-type": "application/json", ...(KEY ? { authorization: `Bearer ${KEY}` } : {}) };

async function probe(): Promise<string | undefined> {
  if (!/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(`${BASE}/`)) return undefined;
  try {
    const res = await fetch(`${BASE}/models`, { headers, signal: AbortSignal.timeout(1500) });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { data?: { id: string }[] };
    return body.data?.[0]?.id;
  } catch {
    return undefined;
  }
}

const localModel = await probe();
const localRef: ModelRef = `openai-compatible:${BASE}#${localModel ?? "none"}`;

class LocalGateway implements Pick<ModelGateway, "generate" | "resolve"> {
  async generate(req: GenerateRequest) {
    const messages = [
      ...(req.system ? [{ role: "system", content: req.system }] : []),
      ...req.messages.map((m) => ({ role: m.role, content: m.parts.map((p) => (p.type === "text" ? p.text : "")).join("") })),
    ];
    const res = await fetch(`${BASE}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ model: localModel, messages, temperature: 0.2, max_tokens: req.maxOutputTokens ?? 2000, response_format: { type: "json_object" } }),
      signal: AbortSignal.timeout(170_000),
    });
    if (!res.ok) throw new Error(`local model answered ${res.status}`);
    const body = (await res.json()) as { choices: { message: { content: string } }[] };
    return { text: body.choices[0]?.message.content ?? "", usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 }, model: req.model ?? localRef };
  }
  async resolve(): Promise<ModelRef> {
    return localRef;
  }
  stream(): AsyncIterable<GenerateChunk> {
    throw new Error("not used");
  }
}

describe.skipIf(!localModel)("live: council prompts on a local model", () => {
  it("reviews the domain-name proposal and contradicts the user with the data", { timeout: 180_000 }, async () => {
    const clock = new TestClock();
    const { db, events } = bus(clock);
    const council = createDecisionCouncil({
      db,
      events,
      models: new LocalGateway(),
      agents: new FakeAgents(makeAgent({ criticModel: localRef })),
      approvals: new FakeApprovals(),
      now: clock.now,
    });
    const proposal: ProposalInput = {
      agentId: "agt_seo",
      kind: "strategy",
      question: "Welke domeinnaam voor de nieuwe warmtepomp-leadsite?",
      userIdea: "warmtepompenradar.nl",
      recommendation: "Registreer warmtepompkopen.nl (2.400 zoekopdrachten/mnd) in plaats van warmtepompenradar.nl (0/mnd)",
      recommendedOptionIndex: 1,
      options: [
        { title: "warmtepompenradar.nl", description: "Idee van de gebruiker", isUserIdea: true, evidence: [ev("Zoekvolume 'warmtepompenradar'", "0/mnd")] },
        { title: "warmtepompkopen.nl", description: "Exact-match op het hoofdzoekwoord", evidence: [ev("Zoekvolume 'warmtepomp kopen'", "2.400/mnd")] },
        { title: "Offertevergelijker", description: "Offertes bij meerdere installateurs" },
      ],
      doNothing: { assessment: "Zonder site geen leads.", isBest: false },
      confidence: 0.75,
    };

    const { critique, decision } = await council.deliberate(proposal);

    expect(critique.criticModel).toBe(localRef);
    expect(["agree", "disagree", "needs-data"]).toContain(critique.verdict);
    expect(critique.strongestCounterArgument.length).toBeGreaterThan(0);
    expect(decision.warnings.filter((w) => w.includes("niet onafhankelijk getoetst"))).toEqual([]);
    if (decision.status !== "needs-data") expect(decision.contradictsUser).toBe(true);
  });

  it("runs the necessity check on a change that is not needed", { timeout: 180_000 }, async () => {
    const clock = new TestClock();
    const { db, events } = bus(clock);
    const ledger = createChangeLedger({
      db,
      events,
      createTask: new FakeTasks().submit,
      models: new LocalGateway(),
      agents: new FakeAgents(makeAgent({ criticModel: localRef })),
      now: clock.now,
    });

    const r = await ledger.propose("agt_seo", {
      resource: "site:warmtepompkopen.nl/page:/kopen",
      kind: "page-meta",
      problem: "De title van /kopen kan misschien nog iets beter",
      evidence: [ev("CTR /kopen (28 dagen), positie 3", "6,1% (gemiddelde voor positie 3: 4%)", { title: "Google Search Console" })],
      expectedEffect: "Iets hogere CTR",
      metric: "gsc:ctr page=/kopen 28d",
      measureAfterDays: 28,
      rollbackPlan: "Oude title terugzetten",
    });

    expect(r.necessity).toBeDefined();
    expect(events.since(0).filter((e) => e.type === "system")).toEqual([]);
  });
});
