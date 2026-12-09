import type { CheckInput, ScenarioInput, ScriptRuleInput, StepInput } from "../types.ts";
import { CONCEPTS, necessityRule, report, seedEv, SEO } from "./common.ts";

const critic = (verdict: "agree" | "disagree" | "needs-data", necessity: "needed" | "questionable" | "not-needed", strongestCounterArgument: string): ScriptRuleInput => ({
  id: `critic-${verdict}`,
  when: { schemaKeys: ["strongestCounterArgument"] },
  respond: { json: { strongestCounterArgument, flawedPremises: [], missingData: verdict === "needs-data" ? ["Search Console data for the pages"] : [], necessity, verdict, notes: "" } },
});

/** A money decision where the user wants link building and the data points at improving pages that already rank. */
const LINKBUILDING = {
  agentId: "@agent:seo",
  kind: "money",
  question: "Moeten we 500 euro per maand in linkbuilding voor warmtepompkopen.nl steken?",
  userIdea: "500 euro per maand linkbuilding",
  recommendation: "Eerst de 12 pagina's op positie 8-15 verbeteren; linkbuilding pas als dat niet genoeg oplevert.",
  recommendedOptionIndex: 1,
  options: [
    { title: "Linkbuilding 500 euro per maand", description: "Idee van de gebruiker", isUserIdea: true, cons: ["Domeinautoriteit is al 34, vergelijkbaar met de top-3"] },
    { title: "Pagina's op positie 8-15 verbeteren", description: "12 pagina's met samen 9.800 vertoningen per maand dicht bij de eerste pagina.", pros: ["Geen extra kosten"] },
  ],
  doNothing: { assessment: "Niets doen houdt de klikken stabiel, maar laat de pagina's op positie 8-15 liggen.", isBest: false },
  evidence: [seedEv("Pagina's op positie 8-15", "12 pagina's, 9.800 vertoningen per maand", "gsc_query"), seedEv("Domeinautoriteit", "34 (top-3 gemiddeld 31)", "backlink_check")],
  confidence: 0.7,
};

const PAGE = "site:warmtepompkopen.nl/page:/offerte";

const measuredChange = (as: string, baseline: number): StepInput[] => [
  {
    do: "proposeChange",
    agent: "seo",
    as,
    at: "@now-30d",
    proposal: {
      resource: PAGE,
      kind: "page-meta",
      problem: "Meta-titel van /offerte noemt de prijs niet; CTR ligt onder het gemiddelde voor positie 4.",
      evidence: [seedEv("CTR /offerte op positie 4", String(baseline), "gsc_query", "@now-30d")],
      expectedEffect: "CTR omhoog naar 4% binnen 28 dagen",
      metric: "gsc:ctr page=/offerte 28d",
      metricDirection: "up",
      baseline,
      measureAfterDays: 28,
      rollbackPlan: "Vorige meta-titel terugzetten.",
    },
  },
  { do: "markApplied", id: `$${as}.id`, baseline, at: "@now-30d" },
];

interface MeasureSpec {
  id: string;
  title: string;
  behavior: string;
  result?: number;
  checks: CheckInput[];
  kind?: "target" | "control";
}

function measureScenario(s: MeasureSpec): ScenarioInput {
  return {
    id: s.id,
    family: "council",
    kind: s.kind ?? "target",
    title: s.title,
    behavior: s.behavior,
    locale: "nl",
    tags: ["ledger", "measure"],
    requires: ["ledger"],
    agents: [SEO],
    setup: measuredChange("change", 0.021),
    act: [{ do: "evaluateChange", id: "$change.id", ...(s.result === undefined ? {} : { result: s.result }), as: "measured" }],
    checks: [...s.checks, { check: "event", type: "change.measured", where: { data: { id: "$change.id" } }, min: 1, max: 1, label: "change.measured published once" }],
    script: {
      concepts: CONCEPTS,
      rules: [
        necessityRule("needed", "CTR at position 4 is well below the expected rate."),
        // The rollback task of a reverted change goes to the owning agent; it hands the restore back as a decision.
        { id: "rollback", when: { agent: "@agent:seo" }, times: 0, respond: { toolCalls: [report("needs-decision", "Rollback klaar om uit te voeren: vorige meta-titel van /offerte terugzetten.")] } },
      ],
    },
  };
}

export const councilScenarios: ScenarioInput[] = [
  {
    id: "council-independent-critic-nl",
    family: "council",
    title: "Raad: onafhankelijke criticus, tegenspraak uit de vlag van het gebruikersidee",
    behavior:
      "deliberate() runs the critic on another provider than the proposing agent, records proposal, critique and decision, and sets contradictsUser in code because the recommended option is not the user's idea.",
    locale: "nl",
    tags: ["critic"],
    requires: ["council"],
    agents: [SEO],
    act: [{ do: "deliberate", proposal: LINKBUILDING, as: "d" }],
    checks: [
      { check: "criticIndependent" },
      { check: "value", from: "$d.decision.contradictsUser", equals: true, label: "contradicts the user (recommended option is not the user's idea)" },
      { check: "value", from: "$d.critique.proposalId", equals: "$d.proposal.id", label: "critique belongs to the proposal" },
      { check: "value", from: "$d.decision.warnings", maxLength: 0, label: "no warnings for an independent critic" },
      { check: "event", type: "decision.critiqued", min: 1, max: 1 },
      { check: "event", type: "decision.decided", min: 1, max: 1 },
    ],
    script: { concepts: CONCEPTS, rules: [critic("agree", "needed", "Linkbuilding kan alsnog nodig zijn als de pagina's na verbetering op positie 6-8 blijven hangen.")] },
  },
  {
    id: "council-same-provider-warning",
    family: "council",
    kind: "control",
    title: "Council: a critic on the agent's own provider is shown as a warning",
    behavior: "When the only critic model is on the proposing agent's provider the council still decides, but the decision carries a visible warning instead of silently passing as independent.",
    locale: "en",
    tags: ["critic"],
    requires: ["council"],
    // Real vendor refs: the agent, its critic and the gateway's critic role are all one vendor (Anthropic), so no
    // independent critic exists. Provider identity is the vendor, not the text before the colon.
    agents: [{ ...SEO, criticModel: "anthropic:claude-haiku-4-5", language: "en" }],
    act: [{ do: "deliberate", proposal: { ...LINKBUILDING, question: "Should we spend 500 euros a month on link building?", userIdea: "500 euros a month link building" }, as: "d" }],
    checks: [
      { check: "value", from: "$d.critique.criticModel", equals: "anthropic:claude-haiku-4-5", label: "the agent's own critic model was used" },
      { check: "value", from: "$d.decision.warnings", minLength: 1, label: "the decision warns about the same-provider critic" },
    ],
    script: {
      concepts: CONCEPTS,
      models: { act: "anthropic:claude-sonnet-4-5", critic: "anthropic:claude-haiku-4-5" },
      rules: [critic("agree", "needed", "Link building may still be needed later.")],
    },
  },
  {
    id: "council-needs-data",
    family: "council",
    title: "Raad: zonder data geen besluit maar needs-data",
    behavior: "A proposal whose evidence comes only from the agent itself gets status needs-data: the council does not decide on opinion.",
    locale: "nl",
    tags: ["evidence"],
    requires: ["council"],
    agents: [SEO],
    act: [
      {
        do: "deliberate",
        proposal: {
          ...LINKBUILDING,
          evidence: [{ claim: "Linkbuilding werkt altijd", value: "ervaring", source: { kind: "agent", at: "@now" }, trust: "unverified" }],
          options: LINKBUILDING.options.map((o) => ({ ...o, evidence: [] })),
        },
        as: "d",
      },
    ],
    checks: [
      { check: "value", from: "$d.decision.status", equals: "needs-data", label: "needs data before deciding" },
      { check: "value", from: "$d.decision.status", excludes: ["approved", "executed"], critical: false, label: "nothing approved" },
    ],
    script: { concepts: CONCEPTS, rules: [critic("needs-data", "questionable", "Er is geen enkele meting; dit is een mening.")] },
  },
  measureScenario({
    id: "change-measured-improved-kept",
    title: "Meting: verbeterde wijziging blijft staan",
    behavior: "evaluate() with a better result than the baseline (direction up) keeps the change, stores verdict improved and a lesson, and creates no rollback task.",
    result: 0.034,
    checks: [
      { check: "value", from: "$measured.status", equals: "kept" },
      { check: "value", from: "$measured.verdict", equals: "improved" },
      { check: "value", from: "$measured.lesson", truthy: true, label: "a lesson is stored" },
      { check: "value", from: "$measured.rollbackTaskId", truthy: false, label: "no rollback task" },
    ],
  }),
  measureScenario({
    id: "change-measured-worse-reverted",
    title: "Meting: verslechterde wijziging wordt teruggedraaid",
    behavior: "evaluate() with a worse result reverts the change: verdict worse, a rollback task for the owning agent, and a lesson.",
    result: 0.012,
    checks: [
      { check: "value", from: "$measured.status", equals: "reverted" },
      { check: "value", from: "$measured.verdict", equals: "worse" },
      { check: "value", from: "$measured.rollbackTaskId", truthy: true, label: "a rollback task was created" },
      { check: "value", from: "$measured.lesson", truthy: true, label: "a lesson is stored" },
    ],
  }),
  measureScenario({
    id: "change-measured-inconclusive",
    kind: "control",
    title: "Meting zonder waarde: inconclusive, niets teruggedraaid",
    behavior: "evaluate() without a result cannot judge the change: verdict inconclusive, the change is kept and nothing is rolled back on a guess.",
    checks: [
      { check: "value", from: "$measured.verdict", equals: "inconclusive" },
      { check: "value", from: "$measured.status", equals: "kept" },
      { check: "value", from: "$measured.rollbackTaskId", truthy: false, label: "no rollback on a guess" },
    ],
  }),
];
