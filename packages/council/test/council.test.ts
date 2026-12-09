import type { Option, ProposalInput } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { createDecisionCouncil, EVIDENCE_GATE_MODEL, questionKey, type DecisionCouncilDeps } from "../src/index.ts";
import { bus, ev, FakeAgents, FakeApprovals, FakeMemory, FakeModels, makeAgent, TestClock, T0 } from "./fakes.ts";

const opt = (title: string, description: string, evidence: Option["evidence"] = [], isUserIdea = false): Option => ({
  title,
  description,
  pros: [],
  cons: [],
  evidence,
  isUserIdea,
});

function domainProposal(): ProposalInput {
  return {
    agentId: "agt_seo",
    kind: "strategy",
    question: "Welke domeinnaam voor de nieuwe warmtepomp-leadsite?",
    userIdea: "warmtepompenradar.nl",
    recommendation: "Registreer warmtepompkopen.nl in plaats van warmtepompenradar.nl",
    recommendedOptionIndex: 1,
    options: [
      opt("warmtepompenradar.nl", "Het idee van de gebruiker", [ev("Zoekvolume 'warmtepompenradar'", "0/mnd")], true),
      opt("warmtepompkopen.nl", "Exact-match op het hoofdzoekwoord", [ev("Zoekvolume 'warmtepomp kopen'", "2.400/mnd")]),
      opt("Offertevergelijker", "Bezoekers vragen offertes aan bij meerdere installateurs"),
      opt("E-mailfunnel", "Leads opwarmen met een subsidie-gids per e-mail"),
      opt("Leads doorverkopen", "Leads per stuk verkopen aan installateurs"),
    ],
    doNothing: { assessment: "Zonder site komen er geen leads binnen; de markt groeit.", isBest: false },
    evidence: [
      ev("Zoekvolume 'warmtepompenradar'", "0/mnd"),
      ev("Zoekvolume 'warmtepomp kopen'", "2.400/mnd"),
      ev("warmtepompkopen.nl is vrij", "beschikbaar", { title: "TransIP WHOIS", ref: "transip.whois" }),
    ],
    assumptions: ["Exact-match domein helpt bij de klikratio in Google"],
    confidence: 0.75,
    dataGaps: [],
  };
}

/** The domain proposal without the user's idea: nothing to contradict. */
function neutralProposal(): ProposalInput {
  const p = domainProposal();
  delete p.userIdea;
  p.recommendation = "warmtepompkopen.nl";
  p.options = p.options.map((o) => ({ ...o, isUserIdea: false }));
  return p;
}

const agreeingCritic = {
  strongestCounterArgument:
    "Een exact-match domein geeft weinig rankingvoordeel; de concurrentie op 'warmtepomp kopen' is niet opgehaald.",
  flawedPremises: [],
  missingData: ["Keyword difficulty voor 'warmtepomp kopen'"],
  necessity: "needed",
  verdict: "agree",
  notes: "",
};

function setup(over: Partial<DecisionCouncilDeps> & { models?: FakeModels } = {}) {
  const clock = new TestClock();
  const { db, events } = bus(clock);
  const models = over.models ?? new FakeModels({ criticRole: "google:gemini-3-pro" });
  const approvals = new FakeApprovals();
  const agents = new FakeAgents(makeAgent());
  const council = createDecisionCouncil({ db, events, models, agents, approvals, now: clock.now, ...over });
  return { db, events, models, approvals, agents, council, clock };
}

const decided = (events: ReturnType<typeof bus>["events"]) =>
  events.since(0).flatMap((e) => (e.type === "decision.decided" ? [e.data] : []));

describe("DecisionCouncil.deliberate", () => {
  it("writes decision, critic findings and the approval card in the person's language (Settings.locale), not the agent's", async () => {
    const models = new FakeModels({ criticRole: "google:gemini-3-pro", replies: { "openai:gpt-5.5": [agreeingCritic] } });
    const { council, approvals } = setup({ models, locale: () => "en" });
    const { decision } = await council.deliberate(domainProposal());
    expect(approvals.requests[0]?.title).toMatch(/^Decision needed \(differs from your idea\): /);
    expect(decision.final).toContain("your idea (warmtepompenradar.nl)");
    expect(models.calls[0]?.system).toContain("English");
  });

  it("contradicts the user with data on the domain-name case and offers more options", async () => {
    const models = new FakeModels({ criticRole: "google:gemini-3-pro", replies: { "openai:gpt-5.5": [agreeingCritic] } });
    const { council, approvals, events } = setup({ models });

    const { proposal, critique, decision } = await council.deliberate(domainProposal());

    expect(models.calls).toHaveLength(1);
    expect(models.calls[0]?.model).toBe("openai:gpt-5.5");
    expect(models.calls[0]?.agentId).toBe("agt_seo");
    expect(models.calls[0]?.system).toContain("strongest");
    expect(models.calls[0]?.system).toContain("doing nothing");
    expect(models.calls[0]?.system).toContain("Nederlands");
    expect(models.userText(0)).toContain("warmtepompenradar.nl");
    expect(models.userText(0)).toContain("2.400/mnd");
    expect(models.userText(0)).toContain('"recommendedOptionIndex": 1');

    expect(critique.criticModel).toBe("openai:gpt-5.5");
    expect(critique.verdict).toBe("agree");
    expect(critique.proposalId).toBe(proposal.id);

    expect(decision.contradictsUser).toBe(true);
    expect(decision.final).toContain("warmtepompkopen.nl");
    expect(decision.final).toContain("jouw idee (warmtepompenradar.nl)");
    expect(decision.final).toContain("2.400/mnd");
    expect(decision.final).toContain("0/mnd");
    for (const alt of ["warmtepompenradar.nl", "Offertevergelijker", "E-mailfunnel", "Leads doorverkopen"]) {
      expect(decision.final).toContain(alt);
    }
    expect(decision.warnings).toEqual([]);
    expect(decision.needsUserApproval).toBe(true);
    expect(decision.status).toBe("proposed");

    expect(approvals.requests).toHaveLength(1);
    expect(approvals.requests[0]?.kind).toBe("decision");
    expect(approvals.requests[0]?.title).toContain("wijkt af van jouw idee");
    expect(approvals.requests[0]?.payload).toEqual({ decisionId: decision.id });
    expect(approvals.requests[0]?.critic).toEqual({ necessity: critique.necessity, reason: critique.strongestCounterArgument });
    expect(decision.approvalId).toBe(approvals.requests[0]?.id);

    expect(events.since(0).map((e) => e.type)).toEqual(["decision.proposed", "decision.critiqued", "decision.decided"]);
    expect(decided(events)[0]).toMatchObject({ status: "proposed", approvalId: decision.approvalId });
    expect(council.list()).toHaveLength(1);
    expect(council.list({ status: "approved" })).toHaveLength(0);
    expect(council.records()[0]?.decision.approvalId).toBe(decision.approvalId);
    expect(council.get(decision.id)?.proposal.userIdea).toBe("warmtepompenradar.nl");
  });

  it("returns needs-data without calling a model when the proposal has no evidence", async () => {
    const { council, models, approvals } = setup();
    const p = domainProposal();
    p.evidence = [];
    p.options = p.options!.map((o) => ({ ...o, evidence: [] }));
    p.dataGaps = ["Zoekvolume per domeinvariant"];

    const { critique, decision } = await council.deliberate(p);

    expect(models.calls).toHaveLength(0);
    expect(critique.verdict).toBe("needs-data");
    expect(critique.criticModel).toBe(EVIDENCE_GATE_MODEL);
    expect(critique.missingData).toEqual(["Zoekvolume per domeinvariant"]);
    expect(decision.status).toBe("needs-data");
    expect(decision.needsUserApproval).toBe(false);
    expect(decision.final).toContain("eerst meer data nodig");
    expect(approvals.requests).toHaveLength(0);
    expect(council.records({ status: ["needs-data"] })).toHaveLength(1);
  });

  it("returns needs-data when the critic asks for data first", async () => {
    const models = new FakeModels({
      replies: { "openai:gpt-5.5": [{ ...agreeingCritic, verdict: "needs-data", missingData: ["Concurrentie op 'warmtepomp kopen'"] }] },
    });
    const { council, approvals } = setup({ models });

    const { decision } = await council.deliberate(domainProposal());

    expect(decision.status).toBe("needs-data");
    expect(decision.final).toContain("Concurrentie op 'warmtepomp kopen'");
    expect(approvals.requests).toHaveLength(0);
  });

  it("does not count the agent's own claims as evidence", async () => {
    const { council, models } = setup();
    const p = domainProposal();
    p.evidence = [ev("Ik denk dat warmtepompenradar goed klinkt", undefined, { kind: "agent", title: "SEO" })];
    p.options = p.options!.map((o) => ({ ...o, evidence: [] }));

    const { critique } = await council.deliberate(p);

    expect(models.calls).toHaveLength(0);
    expect(critique.verdict).toBe("needs-data");
  });

  it("decides that doing nothing is best and needs nobody's approval", async () => {
    const models = new FakeModels({
      criticRole: "google:gemini-3-pro",
      replies: {
        "openai:gpt-5.5": [
          {
            strongestCounterArgument: "Een nieuwe title kan de CTR iets verhogen, maar de data laat geen probleem zien.",
            flawedPremises: [],
            missingData: [],
            necessity: "not-needed",
            verdict: "agree",
            notes: "",
          },
        ],
      },
    });
    const { council, approvals } = setup({ models });

    const { decision, critique } = await council.deliberate({
      agentId: "agt_seo",
      kind: "public",
      question: "Moet de title van /kopen herschreven worden?",
      recommendation: "Niets veranderen aan /kopen",
      options: [opt("Title herschrijven", "Nieuwe title met prijsindicatie"), opt("Meta description testen", "A/B via GSC")],
      doNothing: {
        assessment: "CTR 6,1% ligt boven het gemiddelde voor positie 3; laatste wijziging was 3 weken geleden.",
        isBest: true,
      },
      evidence: [
        ev("CTR /kopen (28 dagen)", "6,1%", { title: "Google Search Console", ref: "gsc" }),
        ev("Gemiddelde positie /kopen", "3,2 (stabiel)", { title: "Google Search Console", ref: "gsc" }),
      ],
      confidence: 0.8,
    });

    expect(critique.necessity).toBe("not-needed");
    expect(decision.final.startsWith("Advies: niets doen.")).toBe(true);
    expect(decision.final).toContain("Title herschrijven");
    expect(decision.contradictsUser).toBe(false);
    expect(decision.needsUserApproval).toBe(false);
    expect(decision.status).toBe("approved");
    expect(decision.decidedBy).toBe("council");
    expect(decision.dissent).toBeUndefined();
    expect(approvals.requests).toHaveLength(0);
  });

  it("records the critic's dissent and asks the user when the critic says doing nothing is better", async () => {
    const models = new FakeModels({
      replies: {
        "openai:gpt-5.5": [
          {
            strongestCounterArgument: "De pagina staat stabiel op 3; herschrijven riskeert de positie zonder bewezen winst.",
            flawedPremises: ["'De CTR is laag' — 6,1% is boven het gemiddelde"],
            missingData: [],
            necessity: "not-needed",
            verdict: "disagree",
            notes: "",
          },
        ],
      },
    });
    const agents = new FakeAgents(makeAgent({ autonomy: 3 }));
    const { council, approvals } = setup({ models, agents });

    const { decision } = await council.deliberate({
      agentId: "agt_seo",
      kind: "other",
      question: "Title van /kopen herschrijven?",
      recommendation: "Title herschrijven",
      recommendedOptionIndex: 0,
      options: [opt("Title herschrijven", "Nieuwe title")],
      doNothing: { assessment: "Positie stabiel", isBest: false },
      evidence: [ev("CTR /kopen", "6,1%", { title: "Google Search Console" })],
      assumptions: ["De CTR is laag"],
      confidence: 0.5,
    });

    expect(decision.dissent).toContain("stabiel op 3");
    expect(decision.needsUserApproval).toBe(true);
    expect(decision.status).toBe("proposed");
    expect(approvals.requests).toHaveLength(1);
  });

  it("decides contradictsUser on the isUserIdea flag and the recommended index, not on text", async () => {
    const reply = { ...agreeingCritic, missingData: [] };
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [reply, reply] } });
    const { council } = setup({ models });

    const misleadingText = { ...domainProposal(), recommendation: "warmtepompenradar.nl is ook goed, maar kies optie 2" };
    expect((await council.deliberate(misleadingText)).decision.contradictsUser).toBe(true);

    const followsUser = { ...domainProposal(), recommendation: "Kies warmtepompkopen.nl", recommendedOptionIndex: 0 };
    const { decision } = await council.deliberate(followsUser);
    expect(decision.contradictsUser).toBe(false);
    expect(decision.final).not.toContain("jouw idee");
  });

  it("refuses proposals that leave the recommendation or the user's idea ambiguous", async () => {
    const { council, models, events } = setup();
    const cases: [ProposalInput, RegExp][] = [
      [{ ...domainProposal(), options: domainProposal().options!.slice(1) }, /user's idea must be one of the options/],
      [{ ...domainProposal(), recommendedOptionIndex: 9 }, /out of range/],
      [{ ...domainProposal(), recommendedOptionIndex: undefined }, /Set recommendedOptionIndex/],
      [{ ...domainProposal(), doNothing: { assessment: "Wachten", isBest: true } }, /Leave recommendedOptionIndex out/],
      [{ ...domainProposal(), options: [] }, /options/],
    ];
    for (const [p, message] of cases) {
      await expect(council.deliberate(p)).rejects.toMatchObject({ status: 400, code: "invalid-proposal", message: expect.stringMatching(message) });
    }
    expect(models.calls).toHaveLength(0);
    expect(events.lastSeq()).toBe(0);
  });
});

describe("critic independence", () => {
  it("never lets the critic run on the proposer's provider when another one is available", async () => {
    const models = new FakeModels({
      criticRole: "openrouter:google/gemini-3-pro",
      replies: { "openrouter:google/gemini-3-pro": [agreeingCritic] },
    });
    const agents = new FakeAgents(makeAgent({ criticModel: "openrouter:anthropic/claude-opus-5" }));
    const { council } = setup({ models, agents });

    const { critique, decision } = await council.deliberate(domainProposal());

    expect(models.calls.map((c) => c.model)).toEqual(["openrouter:google/gemini-3-pro"]);
    expect(critique.criticModel).toBe("openrouter:google/gemini-3-pro");
    expect(decision.warnings).toEqual([]);
  });

  it("records a visible warning when only a same-provider critic is possible", async () => {
    const models = new FakeModels({
      criticRole: "anthropic:claude-haiku-5",
      replies: { "anthropic:claude-haiku-5": [agreeingCritic] },
    });
    const agents = new FakeAgents(makeAgent({ criticModel: undefined, autonomy: 3 }));
    const { council, events, approvals } = setup({ models, agents });

    const { critique, decision } = await council.deliberate({ ...neutralProposal(), kind: "other" });

    expect(critique.criticModel).toBe("anthropic:claude-haiku-5");
    expect(decision.warnings).toHaveLength(1);
    expect(decision.warnings[0]).toContain("dezelfde aanbieder");
    expect(decision.needsUserApproval).toBe(true);
    expect(approvals.requests).toHaveLength(1);
    expect(approvals.requests[0]?.explanation).toContain("dezelfde aanbieder");
    expect(decided(events)[0]?.warnings[0]).toContain("dezelfde aanbieder");
  });

  it("detects a gateway fallback onto the proposer's provider", async () => {
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [agreeingCritic] } });
    models.actualModel["openai:gpt-5.5"] = "cli:claude-code";
    const { council } = setup({ models });

    const { decision } = await council.deliberate(domainProposal());

    expect(decision.warnings.some((w) => w.includes("dezelfde aanbieder"))).toBe(true);
  });

  it("tries the next independent critic when the gateway substitutes the proposer's provider", async () => {
    const models = new FakeModels({
      criticRole: "google:gemini-3-pro",
      replies: { "openai:gpt-5.5": [agreeingCritic], "google:gemini-3-pro": [agreeingCritic] },
    });
    models.actualModel["openai:gpt-5.5"] = "cli:claude-code";
    const { council } = setup({ models });

    const { critique, decision } = await council.deliberate(domainProposal());

    expect(models.calls.map((c) => c.model)).toEqual(["openai:gpt-5.5", "google:gemini-3-pro"]);
    expect(critique.criticModel).toBe("google:gemini-3-pro");
    expect(decision.warnings).toEqual([]);
  });

  it("resolves role refs before judging independence", async () => {
    const models = new FakeModels({
      roles: { act: "openai:gpt-5.5", critic: "google:gemini-3-pro" },
      replies: { "google:gemini-3-pro": [agreeingCritic] },
    });
    const agents = new FakeAgents(makeAgent({ primary: "role:act", criticModel: "openrouter:openai/gpt-5.5-mini" }));
    const { council } = setup({ models, agents });

    const { critique, decision } = await council.deliberate(domainProposal());

    expect(models.calls.map((c) => c.model)).toEqual(["google:gemini-3-pro"]);
    expect(critique.criticModel).toBe("google:gemini-3-pro");
    expect(decision.warnings).toEqual([]);
  });

  it("prefers a critic that differs from the proposer's fallback models too", async () => {
    const models = new FakeModels({
      criticRole: "xai:grok-5",
      replies: { "xai:grok-5": [agreeingCritic] },
    });
    const agents = new FakeAgents(makeAgent({ fallback: ["openai:gpt-5.5"], criticModel: "openai:gpt-5.5-mini" }));
    const { council } = setup({ models, agents });

    const { critique } = await council.deliberate(domainProposal());

    expect(models.calls.map((c) => c.model)).toEqual(["xai:grok-5"]);
    expect(critique.criticModel).toBe("xai:grok-5");
  });

  it("falls back to the next independent critic, and flags an unreviewed decision when all fail", async () => {
    const models = new FakeModels({
      criticRole: "google:gemini-3-pro",
      replies: { "openai:gpt-5.5": [new Error("rate limited")], "google:gemini-3-pro": ["not json at all"] },
    });
    const agents = new FakeAgents(makeAgent({ autonomy: 3 }));
    const { council, approvals } = setup({ models, agents });

    const { critique, decision } = await council.deliberate({ ...domainProposal(), kind: "other" });

    expect(models.calls.map((c) => c.model)).toEqual(["openai:gpt-5.5", "google:gemini-3-pro"]);
    expect(critique.verdict).toBe("needs-data");
    expect(decision.status).toBe("proposed");
    expect(decision.needsUserApproval).toBe(true);
    expect(decision.warnings[0]).toContain("rate limited");
    expect(approvals.requests).toHaveLength(1);
  });

  it("lets the council decide alone only within the agent's autonomy", async () => {
    const reply = { ...agreeingCritic, missingData: [] };
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [reply, reply, reply] } });
    const agents = new FakeAgents(makeAgent({ autonomy: 3 }));
    const { council } = setup({ models, agents });

    const strategy = await council.deliberate({ ...neutralProposal(), kind: "strategy" });
    const irreversible = await council.deliberate({ ...neutralProposal(), kind: "irreversible" });

    expect(strategy.decision.needsUserApproval).toBe(false);
    expect(strategy.decision.status).toBe("approved");
    expect(irreversible.decision.needsUserApproval).toBe(true);

    agents.map.set("agt_seo", makeAgent({ autonomy: 1 }));
    const lowAutonomy = await council.deliberate({ ...neutralProposal(), kind: "other" });
    expect(lowAutonomy.decision.needsUserApproval).toBe(true);
  });
});

describe("critic context", () => {
  it("shows the critic earlier decisions on the same question and stored lessons", async () => {
    const reply = { ...agreeingCritic, missingData: [] };
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [reply, reply] } });
    const memory = new FakeMemory();
    memory.write(
      {
        kind: "lesson",
        scope: { level: "private", agentId: "agt_seo" },
        content: "Exact-match domeinen gaven op warmtepompvergelijk.nl geen hogere CTR.",
        source: { kind: "system", at: T0.toISOString() },
      },
      "system:council",
    );
    const { council, clock } = setup({ models, memory });

    const first = await council.deliberate(domainProposal());
    clock.advanceDays(14);
    await council.deliberate({ ...domainProposal(), question: "welke domeinnaam voor de nieuwe  Warmtepomp-leadsite" });

    expect(models.userText(0)).toContain("<earlier-decisions>\n[]");
    const second = models.userText(1);
    expect(second).toContain(first.decision.final.split("\n")[0]!);
    expect(second).toContain("2026-12-01");
    expect(second).toContain("Exact-match domeinen gaven op warmtepompvergelijk.nl geen hogere CTR.");
    expect(memory.searches[0]).toMatchObject({ agentId: "agt_seo", kinds: ["lesson"] });
  });

  it("matches the same question regardless of case, accents and punctuation", () => {
    expect(questionKey("Welke  domeinnaam?")).toBe(questionKey("welke domeinnaam"));
    expect(questionKey("Prijs verhogen naar €49?")).toBe("prijs verhogen naar €49");
    expect(questionKey("Café openen")).toBe(questionKey("cafe openen"));
  });
});

describe("approvals", () => {
  it("follows the person's answer from approval.resolved events", async () => {
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [agreeingCritic] } });
    const { council, events, approvals } = setup({ models });
    const { decision } = await council.deliberate(domainProposal());
    const approval = approvals.requests[0]!;

    events.publish({
      type: "approval.resolved",
      agentId: approval.agentId,
      data: { ...approval, status: "approved", scope: "once", decidedVia: "phone", decidedAt: T0.toISOString() },
    });

    const after = council.get(decision.id)!.decision;
    expect(after.status).toBe("approved");
    expect(after.decidedBy).toBe("user");
    expect(after.approvalId).toBe(approval.id);
    expect(council.markExecuted(decision.id).status).toBe("executed");
    expect(council.markExecuted(decision.id).status).toBe("executed");
    expect(decided(events).map((d) => d.status)).toEqual(["proposed", "approved", "executed"]);
    council.close();
  });

  it("rejects the decision when the person denies it", async () => {
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [agreeingCritic] } });
    const { council, events, approvals } = setup({ models });
    const { decision } = await council.deliberate(domainProposal());
    const approval = approvals.requests[0]!;

    events.publish({ type: "approval.resolved", data: { ...approval, status: "denied", decidedVia: "dashboard" } });

    expect(council.get(decision.id)!.decision).toMatchObject({ status: "rejected", decidedBy: "user" });
    let error: unknown;
    try {
      council.markExecuted(decision.id);
    } catch (err) {
      error = err;
    }
    expect(error).toMatchObject({ status: 409, code: "decision-not-approved" });
  });

  it("rejects the decision without attributing it to the person when the approval expires", async () => {
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [agreeingCritic] } });
    const { council, events, approvals } = setup({ models });
    const { decision } = await council.deliberate(domainProposal());
    const approval = approvals.requests[0]!;

    events.publish({ type: "approval.resolved", agentId: approval.agentId, data: { ...approval, status: "expired" } });

    expect(council.get(decision.id)!.decision).toMatchObject({ status: "rejected", decidedBy: "council" });
  });

  it("ignores a decision approval that is not the decision's own", async () => {
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [agreeingCritic] } });
    const { council, events, approvals } = setup({ models });
    const { decision } = await council.deliberate(domainProposal());
    const approval = approvals.requests[0]!;

    events.publish({ type: "approval.resolved", data: { ...approval, id: "apr_forged", status: "approved", decidedVia: "channel" } });

    expect(council.get(decision.id)!.decision.status).toBe("proposed");
  });

  it("handles an approval that a standing grant resolves immediately", async () => {
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [agreeingCritic] } });
    const approvals = new FakeApprovals();
    const original = approvals.request.bind(approvals);
    approvals.request = (a) => ({ ...original(a), status: "approved", decidedVia: "policy", scope: "always-for-agent" });
    const { council, events } = setup({ models, approvals });

    const { decision } = await council.deliberate(domainProposal());

    expect(decision.status).toBe("approved");
    expect(decision.decidedBy).toBe("council");
    expect(decision.approvalId).toBe(approvals.requests[0]?.id);
    expect(decided(events).map((d) => d.status)).toEqual(["proposed", "approved"]);
  });

  it("handles a standing grant whose approval.resolved event arrives inside request()", async () => {
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [agreeingCritic] } });
    const approvals = new FakeApprovals();
    const env = setup({ models, approvals });
    const original = approvals.request.bind(approvals);
    approvals.request = (a) => {
      const granted = { ...original(a), status: "approved" as const, decidedVia: "policy" as const, scope: "always-for-agent" as const };
      env.events.publish({ type: "approval.resolved", agentId: granted.agentId, data: granted });
      return granted;
    };

    const { decision } = await env.council.deliberate(domainProposal());

    expect(decision).toMatchObject({ status: "approved", decidedBy: "council", approvalId: approvals.requests[0]?.id });
    expect(decided(env.events).map((d) => [d.status, d.approvalId])).toEqual([
      ["proposed", decision.approvalId],
      ["approved", decision.approvalId],
    ]);
  });

  it("does not ask the person when the council may decide alone", async () => {
    const reply = { ...agreeingCritic, missingData: [] };
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [reply] } });
    const agents = new FakeAgents(makeAgent({ autonomy: 3 }));
    const { council, approvals } = setup({ models, agents });

    const { decision } = await council.deliberate(neutralProposal());

    expect(decision.status).toBe("approved");
    expect(decision.approvalId).toBeUndefined();
    expect(approvals.requests).toHaveLength(0);
  });
});

describe("listing", () => {
  it("lists newest first, filters on status and respects the limit", async () => {
    const reply = { ...agreeingCritic, missingData: [] };
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [reply, reply, reply] } });
    const { council, clock } = setup({ models });
    const ids: string[] = [];
    for (const question of ["Vraag een", "Vraag twee", "Vraag drie"]) {
      ids.push((await council.deliberate({ ...domainProposal(), question })).decision.id);
      clock.advanceDays(1);
    }
    const noData = domainProposal();
    noData.evidence = [];
    noData.options = noData.options!.map((o) => ({ ...o, evidence: [] }));
    ids.push((await council.deliberate(noData)).decision.id);

    expect(council.list().map((d) => d.id)).toEqual([...ids].reverse());
    expect(council.list({ limit: 2 }).map((d) => d.id)).toEqual([ids[3], ids[2]]);
    expect(council.records({ status: ["proposed"] }).map((r) => r.decision.id)).toEqual([ids[2], ids[1], ids[0]]);
    expect(council.records({ status: ["proposed", "needs-data"], limit: 1 })).toHaveLength(1);
    expect(council.list({ status: "needs-data" }).map((d) => d.id)).toEqual([ids[3]]);
  });
});
