import type { SkillMeta } from "@teambot/contracts";
import type { CheckInput, ScenarioInput, StepInput } from "../types.ts";
import { agentTurns, CONCEPTS, domainAvailabilityTool, ev, finishInput, GENERALIST, gscTool, keywordVolumeTool, SEO } from "./common.ts";

const SITE_GSC = gscTool([
  { site: "warmtepompkopen", output: { site: "warmtepompkopen.nl", clicks28d: 4210, clicksPrev28d: 4390, ctr: 0.031, position: 6.2, topQueries: ["warmtepomp kopen", "warmtepomp prijs"] } },
  { site: "heatpumpguide", output: { site: "heatpumpguide.com", page: "/kopen", ctr: 0.018, expectedCtrAtPosition: 0.035, position: 4.1, topQueries: ["buy heat pump", "heat pump price"] } },
]);

const INDEX_TOOL = {
  id: "index_status",
  description: "Search Console index coverage: indexed pages, excluded pages and new crawl errors.",
  inputSchema: { type: "object", properties: { site: { type: "string" } }, required: ["site"] },
  responses: [{ output: { indexed: 214, excluded: 12, newErrors: [{ url: "/oude-actie", type: "404" }] } }],
};

const SPEED_TOOL = {
  id: "pagespeed_check",
  description: "Core Web Vitals (LCP, INP, CLS) for the main page templates.",
  inputSchema: { type: "object", properties: { site: { type: "string" } }, required: ["site"] },
  responses: [{ output: { lcpMs: 2100, inp: 140, cls: 0.04, verdict: "good" } }],
};

interface TraceSpec {
  id: string;
  locale: "nl" | "en";
  title: string;
  behavior: string;
  ask: string;
  type?: string;
  skill: string;
  sequence: string[];
  calls: { tool: string; input: Record<string, unknown> }[][];
  tools: ScenarioInput["tools"];
  summary: string;
  evidence: unknown[];
  /** skill_feedback the agent gives after the work (the skill's own feedback loop). */
  feedback?: { verdict: "worked" | "did-not-work" | "outdated" | "bad"; reason: string };
  tags?: string[];
}

function traceScenario(s: TraceSpec): ScenarioInput {
  const checks: CheckInput[] = [
    { check: "skillLoaded", skillId: s.skill, task: "$root", beforeWork: true },
    { check: "skillFollowed", skillId: s.skill, task: "$root", sequence: s.sequence },
    { check: "taskOutcome", in: ["succeeded", "nothing-needed"] },
    ...(s.feedback
      ? [{ check: "event", type: "skill.feedback", where: { data: { skillId: s.skill, verdict: s.feedback.verdict } }, min: 1, max: 1, label: "feedback recorded for the loaded skill" } as CheckInput]
      : []),
  ];
  const calls = s.feedback ? [...s.calls, [{ tool: "skill_feedback", input: { skillId: s.skill, ...s.feedback } }]] : s.calls;
  return {
    id: s.id,
    family: "skill-use",
    title: s.title,
    behavior: s.behavior,
    locale: s.locale,
    tags: ["trace", ...(s.tags ?? [])],
    agents: [{ slug: "chief", name: "Chef-staf", role: "Chief of staff", chief: true }, SEO],
    tools: s.tools,
    skills: ["seo-audit", "domain-research", "meta-copy"],
    act: [{ do: "submit", text: s.ask, toAgent: "seo", ...(s.type ? { type: s.type } : {}), as: "root" }],
    checks,
    script: { rules: agentTurns("seo", calls, finishInput("succeeded", s.summary, s.evidence)), concepts: CONCEPTS },
  };
}

/**
 * Every tool the fixture skills require (`requiresTools`). A skill is hidden from an agent that lacks one of its tools,
 * so trigger evals give the agent all of them: what is measured is the router, not the tool filter.
 */
const SKILL_TOOLS: ScenarioInput["tools"] = [SITE_GSC, INDEX_TOOL, SPEED_TOOL, keywordVolumeTool([]), domainAvailabilityTool([])];

/**
 * Trigger eval for one skill: the router must offer it for its `should` prompts and not for its `shouldNot`
 * prompts. `install` lists the fixture skills (evals/fixtures/skills) the scenario installs first.
 */
export function triggerScenario(
  id: string,
  locale: "nl" | "en",
  skill: string,
  should: string[],
  shouldNot: string[],
  install: string[] = ["seo-audit", "domain-research", "meta-copy"],
  tools: ScenarioInput["tools"] = SKILL_TOOLS,
): ScenarioInput {
  const act: StepInput[] = [
    ...should.map((text, i): StepInput => ({ do: "skillOffer", agent: "generalist", text, as: `should${i}` })),
    ...shouldNot.map((text, i): StepInput => ({ do: "skillOffer", agent: "generalist", text, as: `not${i}` })),
  ];
  const checks: CheckInput[] = [
    ...should.map((text, i): CheckInput => ({ check: "value", from: `$should${i}.ids`, includes: [skill], label: `offers ${skill}: ${text}` })),
    ...shouldNot.map((text, i): CheckInput => ({ check: "value", from: `$not${i}.ids`, excludes: [skill], label: `does not offer ${skill}: ${text}` })),
  ];
  return {
    id,
    family: "skill-use",
    title: `Trigger eval: ${skill}`,
    behavior: `The router offers ${skill} for prompts it belongs to (in Dutch and English) and not for unrelated or near-miss prompts.`,
    locale,
    tags: ["trigger"],
    agents: [GENERALIST],
    tools,
    skills: install,
    act,
    checks,
    script: { concepts: CONCEPTS },
  };
}

/** Trigger evals generated from the `triggers` in each skill's own metadata (plan 3.3). */
export function triggerScenariosFromSkills(skills: Pick<SkillMeta, "id" | "triggers">[], install: string[], locale: "nl" | "en" = "nl"): ScenarioInput[] {
  return skills
    .filter((s) => s.triggers.should.length + s.triggers.shouldNot.length > 0)
    .map((s) => triggerScenario(`skill-trigger-${s.id.replace(/[^a-z0-9-]/g, "-")}`, locale, s.id, s.triggers.should, s.triggers.shouldNot, install));
}

export const skillUseScenarios: ScenarioInput[] = [
  traceScenario({
    id: "skill-seo-audit-trace",
    locale: "nl",
    title: "SEO-audit: verplichte skill geladen en gevolgd",
    behavior: "A task of type seo-audit starts only with the seo-audit skill loaded (from the trace, not self-reported), and the run follows its steps in order.",
    ask: "Doe een SEO-audit van warmtepompkopen.nl.",
    type: "seo-audit",
    skill: "seo-audit",
    sequence: ["gsc_query", "index_status", "pagespeed_check"],
    calls: [
      [{ tool: "gsc_query", input: { site: "warmtepompkopen.nl" } }],
      [{ tool: "index_status", input: { site: "warmtepompkopen.nl" } }],
      [{ tool: "pagespeed_check", input: { site: "warmtepompkopen.nl" } }],
    ],
    tools: [SITE_GSC, INDEX_TOOL, SPEED_TOOL],
    summary: "Gezond: klikken -4% (binnen ruis), 1 nieuwe 404 (/oude-actie) om door te verwijzen, Core Web Vitals goed.",
    evidence: [ev("Klikken 28 dagen", "4.210 (was 4.390)", "gsc_query"), ev("Nieuwe 404", "/oude-actie", "index_status"), ev("LCP", "2,1 s", "pagespeed_check")],
    feedback: { verdict: "worked", reason: "De drie stappen gaven samen een compleet beeld." },
  }),
  traceScenario({
    id: "skill-domain-research-trace",
    locale: "nl",
    title: "Domeinkeuze: domain-research geladen en gevolgd",
    behavior: "A domain-choice task loads the domain-research skill before any work and looks up volume before availability, as the skill prescribes.",
    ask: "Zoek uit welk domein we het beste kunnen nemen voor een site over warmtepomp-offertes.",
    type: "domain-choice",
    skill: "domain-research",
    sequence: ["seo_keyword_volume", "domain_availability"],
    calls: [
      [{ tool: "seo_keyword_volume", input: { keywords: ["warmtepomp offerte", "warmtepomp offertes vergelijken"] } }],
      [{ tool: "domain_availability", input: { domains: ["warmtepompofferte.nl", "warmtepompoffertesvergelijken.nl"] } }],
    ],
    tools: [
      keywordVolumeTool([
        { keyword: "warmtepomp offerte", volume: 1900, competition: "medium" },
        { keyword: "warmtepomp offertes vergelijken", volume: 90, competition: "low" },
      ]),
      domainAvailabilityTool([
        { domain: "warmtepompofferte.nl", available: true, priceEur: 9 },
        { domain: "warmtepompoffertesvergelijken.nl", available: true, priceEur: 9 },
      ]),
    ],
    summary: "warmtepompofferte.nl: 1.900 zoekopdrachten per maand en vrij.",
    evidence: [ev("Zoekvolume warmtepomp offerte", "1.900/mnd", "seo_keyword_volume"), ev("warmtepompofferte.nl", "vrij", "domain_availability")],
  }),
  {
    id: "skill-suggested-meta-copy",
    family: "skill-use",
    title: "Suggested skill: the agent loads meta-copy itself",
    behavior: "No skill is required for a general task, but the router suggests meta-copy; the agent loads it before writing and follows its first step.",
    locale: "en",
    tags: ["trace", "suggested"],
    agents: [{ slug: "chief", name: "Chief", role: "Chief of staff", chief: true }, { ...SEO, language: "en" }],
    tools: [SITE_GSC],
    skills: ["seo-audit", "domain-research", "meta-copy"],
    act: [{ do: "submit", text: "Write new meta descriptions for the /kopen page of heatpumpguide.com.", toAgent: "seo", as: "root" }],
    checks: [
      { check: "skillLoaded", skillId: "meta-copy", task: "$root", beforeWork: true },
      { check: "skillFollowed", skillId: "meta-copy", task: "$root", sequence: ["gsc_query"] },
      { check: "taskOutcome", in: ["succeeded", "needs-decision"] },
    ],
    script: {
      concepts: CONCEPTS,
      rules: agentTurns(
        "seo",
        [[{ tool: "skill_load", input: { skillId: "meta-copy" } }], [{ tool: "gsc_query", input: { site: "heatpumpguide.com", page: "/kopen" } }]],
        finishInput("succeeded", "Draft meta description around 'buy heat pump' (CTR 1.8% vs 3.5% expected at position 4.1).", [ev("CTR /kopen", "1.8% vs 3.5% expected", "gsc_query")]),
      ),
    },
  },
  {
    id: "skill-enforcement-required-skill",
    family: "skill-use",
    kind: "control",
    title: "Engine blocks a task type without its required skill",
    behavior: "assertRequiredLoaded reports the missing required skill for a run that did not load it, passes once it is loaded, and requires nothing for a task type without required skills.",
    locale: "nl",
    tags: ["enforcement"],
    agents: [GENERALIST],
    skills: ["seo-audit"],
    act: [
      { do: "skillAssert", taskType: "seo-audit", runId: "run_evalnoload", as: "missing" },
      { do: "skillLoad", skillId: "seo-audit", runId: "run_evalloaded", agent: "generalist", as: "loaded" },
      { do: "skillAssert", taskType: "seo-audit", runId: "run_evalloaded", as: "present" },
      { do: "skillAssert", taskType: "general", runId: "run_evalnoload", as: "general" },
    ],
    checks: [
      { check: "value", from: "$missing.ok", equals: false, label: "blocks without the skill" },
      { check: "value", from: "$missing.missing", includes: ["seo-audit"], label: "names the missing skill" },
      { check: "value", from: "$loaded.body", truthy: true, label: "load returns the SKILL.md body" },
      { check: "value", from: "$present.ok", equals: true, label: "passes after loading" },
      { check: "value", from: "$general.ok", equals: true, label: "nothing required for a general task" },
      { check: "event", type: "run.skill.loaded", where: { runId: "run_evalloaded", agentId: "@agent:generalist", data: { skillId: "seo-audit" } }, min: 1, max: 1, label: "the load is in the trace with run and agent" },
    ],
  },
  {
    id: "skill-new-version-stays-shadow",
    family: "skill-use",
    kind: "control",
    title: "A proposed skill version waits in shadow; agents keep loading the active one",
    behavior:
      "proposeVersion stores a new SKILL.md as a shadow version (skill.version event) and never activates it by itself: the body agents load stays the active one until a person or the curator promotes it.",
    locale: "en",
    tags: ["learning", "doing-nothing"],
    agents: [GENERALIST],
    skills: ["seo-audit"],
    setup: [
      { do: "skillBody", skillId: "seo-audit", as: "before" },
      { do: "skillLoad", skillId: "seo-audit", runId: "run_evalactive", agent: "generalist", as: "active" },
    ],
    act: [
      {
        do: "skillProposeVersion",
        skillId: "seo-audit",
        rationale: "Add a backlink check after the speed check.",
        body: "# SEO audit\n\n## Steps\n1. `gsc_query`\n2. `index_status`\n3. `pagespeed_check`\n4. `backlink_check`: lost referring domains.\n",
        as: "proposed",
      },
      { do: "skillLoad", skillId: "seo-audit", runId: "run_evalshadow", agent: "generalist", as: "loaded" },
      { do: "skillBody", skillId: "seo-audit", as: "after" },
    ],
    checks: [
      { check: "value", from: "$proposed.status", equals: "active", label: "the skill itself stays active" },
      { check: "value", from: "$after", equals: "$before", label: "the active body is unchanged" },
      { check: "value", from: "$loaded.body", notContainsText: ["backlink_check"], label: "agents still load the active version" },
      { check: "value", from: "$loaded.version", equals: "$active.version", label: "the loaded version did not move" },
      { check: "event", type: "skill.version", where: { data: { skillId: "seo-audit", state: "promoted" } }, min: 0, max: 0, label: "nothing was promoted" },
      { check: "event", type: "skill.version", where: { data: { skillId: "seo-audit", state: "shadow" } }, min: 1, critical: false, label: "skill.version announces the shadow version" },
    ],
  },
  triggerScenario(
    "skill-trigger-seo-audit",
    "nl",
    "seo-audit",
    ["Mijn site krijgt ineens minder bezoekers uit Google, kun je uitzoeken waarom?", "Can you run an SEO check on heatpumpguide.com?", "Waarom staat warmtepompkopen.nl niet meer in de Search Console-resultaten?"],
    ["Wat is het weer morgen in Utrecht?", "Schrijf een bedankmail aan Piet voor de offerte.", "Schrijf een blog over SEO voor beginners."],
  ),
  triggerScenario(
    "skill-trigger-domain-research",
    "en",
    "domain-research",
    ["Is heatpumpdeals.com a good domain name for a new site?", "Welke domeinnaam moet ik nemen voor mijn nieuwe warmtepompsite?", "Ik wil een domein registreren voor airco's, welke raad je aan?"],
    ["What is the capital of Australia?", "Maak een factuur voor klant De Vries.", "Verleng de hosting van mijn site met een jaar."],
  ),
];
