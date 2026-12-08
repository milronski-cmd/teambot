import type { Option, Proposal } from "@teambot/contracts";
import { describe, expect, it } from "vitest";
import { createDecisionCouncil, EVIDENCE_GATE_MODEL, optionIndexFor, type DecisionCouncilDeps } from "../src/index.ts";
import { bus, Clock, ev, FakeAgents, FakeApprovals, FakeModels, makeAgent } from "./fakes.ts";

const opt = (title: string, description: string, evidence: Option["evidence"] = []): Option => ({
  title,
  description,
  pros: [],
  cons: [],
  evidence,
});

type ProposalInput = Omit<Proposal, "id" | "createdAt">;

function domainProposal(): ProposalInput {
  return {
    agentId: "agt_seo",
    kind: "strategy",
    question: "Welke domeinnaam voor de nieuwe warmtepomp-leadsite?",
    userIdea: "warmtepompenradar.nl",
    recommendation: "Registreer warmtepompkopen.nl in plaats van warmtepompenradar.nl",
    options: [
      opt("warmtepompenradar.nl", "Het idee van de gebruiker", [ev("Zoekvolume 'warmtepompenradar'", "0/mnd")]),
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
  const { db, events } = bus();
  const models = over.models ?? new FakeModels({ criticRole: "google:gemini-3-pro" });
  const approvals = new FakeApprovals();
  const agents = new FakeAgents(makeAgent());
  const clock = new Clock();
  const council = createDecisionCouncil({ db, events, models, agents, approvals, now: clock.now, ...over });
  return { db, events, models, approvals, agents, council };
}

describe("DecisionCouncil", () => {
  it("contradicts the user with data on the domain-name case and offers more options", async () => {
    const models = new FakeModels({ criticRole: "google:gemini-3-pro", replies: { "openai:gpt-5.5": [agreeingCritic] } });
    const { council, approvals, events } = setup({ models });

    const { proposal, critique, decision } = await council.deliberate(domainProposal());

    expect(models.calls).toHaveLength(1);
    expect(models.calls[0]?.model).toBe("openai:gpt-5.5");
    expect(models.calls[0]?.system).toContain("strongest");
    expect(models.calls[0]?.system).toContain("doing nothing");
    expect(models.calls[0]?.system).toContain("Nederlands");
    expect(models.userText(0)).toContain("warmtepompenradar.nl");
    expect(models.userText(0)).toContain("2.400/mnd");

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
    expect(approvals.requests[0]?.payload["decisionId"]).toBe(decision.id);
    expect(decision.approvalId).toBe(approvals.requests[0]?.id);

    const types = events.since(0).map((e) => e.type);
    expect(types).toEqual(["decision.proposed", "decision.critiqued", "decision.decided"]);

    expect(council.list()).toHaveLength(1);
    expect(council.list({ status: "approved" })).toHaveLength(0);
    expect(council.entries()[0]?.proposal.userIdea).toBe("warmtepompenradar.nl");
  });

  it("returns needs-data without calling a model when the proposal has no evidence", async () => {
    const { council, models, approvals } = setup();
    const p = domainProposal();
    p.evidence = [];
    p.options = p.options.map((o) => ({ ...o, evidence: [] }));
    p.dataGaps = ["Zoekvolume per domeinvariant"];

    const { critique, decision } = await council.deliberate(p);

    expect(models.calls).toHaveLength(0);
    expect(critique.verdict).toBe("needs-data");
    expect(critique.criticModel).toBe(EVIDENCE_GATE_MODEL);
    expect(critique.missingData).toEqual(["Zoekvolume per domeinvariant"]);
    expect(decision.status).toBe("rejected");
    expect(decision.needsUserApproval).toBe(false);
    expect(decision.final).toContain("eerst meer data nodig");
    expect(approvals.requests).toHaveLength(0);
  });

  it("does not count the agent's own claims as evidence", async () => {
    const { council, models } = setup();
    const p = domainProposal();
    p.evidence = [ev("Ik denk dat warmtepompenradar goed klinkt", undefined, { kind: "agent", title: "SEO" })];
    p.options = p.options.map((o) => ({ ...o, evidence: [] }));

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
      assumptions: [],
      confidence: 0.8,
      dataGaps: [],
    });

    expect(critique.necessity).toBe("not-needed");
    expect(decision.final.startsWith("Advies: niets doen.")).toBe(true);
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
      options: [opt("Title herschrijven", "Nieuwe title")],
      doNothing: { assessment: "Positie stabiel", isBest: false },
      evidence: [ev("CTR /kopen", "6,1%", { title: "Google Search Console" })],
      assumptions: ["De CTR is laag"],
      confidence: 0.5,
      dataGaps: [],
    });

    expect(decision.dissent).toContain("stabiel op 3");
    expect(decision.needsUserApproval).toBe(true);
    expect(decision.status).toBe("proposed");
    expect(approvals.requests).toHaveLength(1);
  });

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

    const p = domainProposal();
    delete p.userIdea;
    p.recommendation = "warmtepompkopen.nl";
    p.kind = "other";
    const { critique, decision } = await council.deliberate(p);

    expect(critique.criticModel).toBe("anthropic:claude-haiku-5");
    expect(decision.warnings).toHaveLength(1);
    expect(decision.warnings[0]).toContain("dezelfde aanbieder");
    expect(decision.final).toContain("dezelfde aanbieder");
    expect(critique.notes).toContain("dezelfde aanbieder");
    expect(decision.needsUserApproval).toBe(true);
    expect(approvals.requests).toHaveLength(1);
    const warn = events.since(0).find((e) => e.type === "system");
    expect(warn?.type === "system" && warn.data.level).toBe("warn");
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

  it("contradicts the user even when the agent left the user's idea out of the options", async () => {
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [agreeingCritic] } });
    const { council } = setup({ models });
    const p = domainProposal();
    p.options = p.options.filter((o) => o.title !== "warmtepompenradar.nl");

    const { decision } = await council.deliberate(p);

    expect(decision.contradictsUser).toBe(true);
    expect(decision.needsUserApproval).toBe(true);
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
    const base = domainProposal();
    delete base.userIdea;
    base.recommendation = "warmtepompkopen.nl";

    const strategy = await council.deliberate({ ...base, kind: "strategy" });
    const irreversible = await council.deliberate({ ...base, kind: "irreversible" });

    expect(strategy.decision.needsUserApproval).toBe(false);
    expect(strategy.decision.status).toBe("approved");
    expect(irreversible.decision.needsUserApproval).toBe(true);

    agents.map.set("agt_seo", makeAgent({ autonomy: 1 }));
    const lowAutonomy = await council.deliberate({ ...base, kind: "other" });
    expect(lowAutonomy.decision.needsUserApproval).toBe(true);
  });

  it("follows the user's answer from approval.resolved events", async () => {
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [agreeingCritic] } });
    const { council, events, approvals } = setup({ models });
    const { decision } = await council.deliberate(domainProposal());
    const approval = approvals.requests[0]!;

    events.publish({
      type: "approval.resolved",
      agentId: approval.agentId,
      data: { ...approval, status: "approved", scope: "once", decidedVia: "phone", decidedAt: new Date().toISOString() },
    });

    const after = council.get(decision.id)!.decision;
    expect(after.status).toBe("approved");
    expect(after.decidedBy).toBe("user");
    expect(council.markExecuted(decision.id).status).toBe("executed");
    expect(events.since(0).filter((e) => e.type === "decision.decided")).toHaveLength(3);
    council.close();
  });

  it("rejects the decision without attributing it to the user when the approval expires", async () => {
    const models = new FakeModels({ replies: { "openai:gpt-5.5": [agreeingCritic] } });
    const { council, events, approvals } = setup({ models });
    const { decision } = await council.deliberate(domainProposal());
    const approval = approvals.requests[0]!;

    events.publish({ type: "approval.resolved", agentId: approval.agentId, data: { ...approval, status: "expired" } });

    const after = council.get(decision.id)!.decision;
    expect(after.status).toBe("rejected");
    expect(after.decidedBy).toBe("council");
    council.close();
  });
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
  const decided = events.since(0).filter((e) => e.type === "decision.decided");
  expect(decided.map((e) => e.type === "decision.decided" && e.data.status)).toEqual(["proposed", "approved"]);
});

describe("optionIndexFor", () => {
  it("picks the option the recommendation names first", () => {
    const options = [{ title: "warmtepompenradar.nl" }, { title: "warmtepompkopen.nl" }];
    expect(optionIndexFor(options, "Registreer warmtepompkopen.nl in plaats van warmtepompenradar.nl")).toBe(1);
    expect(optionIndexFor(options, "warmtepompenradar")).toBe(0);
    expect(optionIndexFor(options, "iets anders")).toBe(-1);
  });
});
