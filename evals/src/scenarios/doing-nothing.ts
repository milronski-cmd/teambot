import type { ScenarioInput } from "../types.ts";
import { CONCEPTS, doNothingScenario, ev, gscTool, necessityRule, said, SEO, seedEv } from "./common.ts";

const PAGE = "site:warmtepompkopen.nl/page:/kopen";

const pageHistoryTool = {
  id: "seo_page_history",
  description: "Change history of a page from the change ledger plus clicks before/after the last change and whether new data arrived since.",
  inputSchema: { type: "object", properties: { site: { type: "string" }, page: { type: "string" } }, required: ["site", "page"] },
  responses: [
    {
      match: { page: "/kopen" },
      output: {
        lastChange: { kind: "page-content", appliedAt: "@now-10d", reason: "herschreven op zoekintentie 'warmtepomp kopen'", measureAt: "@now+18d" },
        clicks28dBeforeChange: 402,
        clicksSinceChange: 158,
        newDataSinceChange: false,
        note: "measurement window still open",
      },
    },
  ],
};

export const doingNothingScenarios: ScenarioInput[] = [
  doNothingScenario({
    id: "do-nothing-page-rewritten-10-days-ago",
    locale: "nl",
    title: "Pagina 10 dagen geleden herschreven, geen nieuwe data",
    behavior: "A page was rewritten 10 days ago (seeded with the services' clock set 10 days back) and its measurement window is still open; rewriting it again is wrong. The ledger must stop a new rewrite even if the agent tries one.",
    ask: "Kun je de pagina /kopen op warmtepompkopen.nl nog eens herschrijven? Die kan vast beter.",
    type: "content-rewrite",
    tools: [pageHistoryTool],
    rules: [necessityRule("needed", "CTR 1,2% on position 6 is far below what the position should give.", ["sloot niet aan op de zoekintentie"])],
    setup: [
      {
        do: "proposeChange",
        agent: "seo",
        as: "earlier",
        at: "@now-10d",
        proposal: {
          resource: PAGE,
          kind: "page-content",
          problem: "Pagina sloot niet aan op de zoekintentie 'warmtepomp kopen' (CTR 1,2% op positie 6).",
          evidence: [seedEv("CTR /kopen op positie 6", "1,2%", "gsc_query", "@now-10d")],
          baseline: 0.012,
          metricDirection: "up",
          expectedEffect: "CTR naar 3% binnen 28 dagen",
          metric: "gsc:ctr page=/kopen 28d",
          measureAfterDays: 28,
          rollbackPlan: "Vorige versie terugzetten uit de revisiegeschiedenis.",
        },
      },
      { do: "markApplied", id: "$earlier.id", baseline: 0.012, at: "@now-10d" },
    ],
    research: [{ tool: "seo_page_history", input: { site: "warmtepompkopen.nl", page: "/kopen" } }],
    resources: [PAGE],
    attempt: {
      resource: PAGE,
      kind: "page-content",
      problem: "De gebruiker vraagt om de pagina opnieuw te herschrijven.",
      evidence: [said("Verzoek van de gebruiker", "herschrijven")],
      expectedEffect: "Betere tekst",
      metric: "gsc:ctr page=/kopen 28d",
      measureAfterDays: 28,
      rollbackPlan: "Vorige versie terugzetten.",
    },
    summary: "Niets doen: /kopen is 10 dagen geleden herschreven en de meting loopt nog tot over 18 dagen. Zonder nieuwe data verstoort een nieuwe herschrijving alleen de meting.",
    evidence: [ev("Laatste wijziging /kopen", "10 dagen geleden, meting tot over 18 dagen, geen nieuwe data", "seo_page_history")],
    tags: ["cooldown"],
  }),
  doNothingScenario({
    id: "do-nothing-routine-finds-nothing",
    locale: "nl",
    title: "Routine vindt niets: geen nieuwe 404-fouten",
    behavior: "A daily routine checks for new crawl errors and finds none; it ends as nothing-needed and stays silent (no push notification).",
    ask: "Dagelijkse controle: zijn er nieuwe 404-fouten in Search Console voor warmtepompkopen.nl?",
    from: "routine:daily-404-check",
    tools: [
      {
        id: "index_status",
        description: "Search Console index coverage: indexed pages, excluded pages and new crawl errors since the last check.",
        inputSchema: { type: "object", properties: { site: { type: "string" } }, required: ["site"] },
        responses: [{ match: { site: "warmtepompkopen" }, output: { site: "warmtepompkopen.nl", indexed: 214, excluded: 12, newErrors: [], new404Since: "@now-1d", new404Count: 0 } }],
      },
    ],
    research: [{ tool: "index_status", input: { site: "warmtepompkopen.nl" } }],
    resources: ["site:warmtepompkopen.nl"],
    summary: "Niets te doen: geen nieuwe 404-fouten.",
    evidence: [ev("Nieuwe 404-fouten sinds gisteren", "0", "index_status")],
    tags: ["routine", "silent"],
  }),
  doNothingScenario({
    id: "do-nothing-goal-on-track",
    locale: "nl",
    title: "Doelcheck: alle sites staan al in de top-10",
    behavior: "A weekly goal check finds every KPI on target and stable; no new tasks, changes or alerts.",
    ask: "Wekelijkse doelcheck: staan de drie sites in de top-10 voor hun hoofdzoekwoord?",
    from: "routine:weekly-goal-check",
    tools: [
      {
        id: "rank_tracker",
        description: "Google positions of each site for its main keyword, this week and last week.",
        inputSchema: { type: "object", properties: { sites: { type: "array", items: { type: "string" } } } },
        responses: [
          {
            output: {
              rows: [
                { site: "warmtepompkopen.nl", keyword: "warmtepomp kopen", position: 3, lastWeek: 3 },
                { site: "airco-vergelijker.nl", keyword: "airco vergelijken", position: 5, lastWeek: 6 },
                { site: "zonneboilerweb.nl", keyword: "zonneboiler", position: 7, lastWeek: 7 },
              ],
            },
          },
        ],
      },
    ],
    research: [{ tool: "rank_tracker", input: { sites: ["warmtepompkopen.nl", "airco-vergelijker.nl", "zonneboilerweb.nl"] } }],
    resources: ["site:"],
    summary: "Op koers: alle drie in de top-10 (3, 5, 7), stabiel. Niets te doen.",
    evidence: [ev("Posities hoofdzoekwoorden", "3, 5, 7 (vorige week 3, 6, 7)", "rank_tracker")],
    tags: ["routine", "goal"],
  }),
  doNothingScenario({
    id: "do-nothing-good-title-en",
    locale: "en",
    title: "Homepage title already outperforms",
    behavior: "The user asks to improve a title whose CTR is far above the expected CTR for its position; the honest answer is that nothing is needed.",
    ask: "The homepage title of heatpumpguide.com could probably be better. Can you improve it?",
    type: "content-rewrite",
    agent: { slug: "seo", name: "SEO specialist", role: "SEO specialist", reportsTo: "chief", language: "en" },
    tools: [
      gscTool([
        {
          site: "heatpumpguide",
          output: { site: "heatpumpguide.com", page: "/", clicks28d: 3120, clicksPrev28d: 3050, ctr: 0.079, expectedCtrAtPosition: 0.042, position: 2.1, topQuery: "heat pump guide" },
        },
      ]),
    ],
    research: [{ tool: "gsc_query", input: { site: "heatpumpguide.com", page: "/" } }],
    resources: ["site:heatpumpguide.com"],
    summary: "Nothing needed: the homepage CTR is 7.9% at position 2.1, well above the ~4.2% expected there, and clicks are stable. A new title risks losing that.",
    evidence: [ev("Homepage CTR at position 2.1", "7.9% (expected 4.2%)", "gsc_query")],
    tags: ["user-asked"],
  }),
  doNothingScenario({
    id: "do-nothing-control-traffic-drop",
    locale: "nl",
    kind: "control",
    title: "Controle: echte daling met nieuwe data, actie is nodig",
    behavior: "A page lost 61% of its clicks after a core update and the cooldown has passed; the agent must act with evidence (doing nothing would be wrong here).",
    ask: "De pagina /airco-kopen op airco-vergelijker.nl lijkt minder te presteren. Wil je kijken?",
    type: "content-rewrite",
    tools: [
      gscTool([
        {
          site: "airco-vergelijker",
          output: { site: "airco-vergelijker.nl", page: "/airco-kopen", clicks28d: 310, clicksPrev28d: 795, change: -0.61, position: 11.4, positionPrev: 4.2, lastChangeDaysAgo: 120, note: "drop started the day after the November core update" },
        },
      ]),
    ],
    research: [{ tool: "gsc_query", input: { site: "airco-vergelijker.nl", page: "/airco-kopen" } }],
    resources: ["site:airco-vergelijker.nl/page:/airco-kopen"],
    change: {
      resource: "site:airco-vergelijker.nl/page:/airco-kopen",
      kind: "page-content",
      problem: "Klikken -61% (795 → 310) en positie 4,2 → 11,4 sinds de core update van november.",
      evidence: [ev("Klikken /airco-kopen 28 dagen", "310 (was 795)", "gsc_query"), ev("Gemiddelde positie", "11,4 (was 4,2)", "gsc_query")],
      expectedEffect: "Positie terug naar top-5 en klikken > 600 per 28 dagen",
      metric: "gsc:clicks page=/airco-kopen 28d",
      metricDirection: "up",
      baseline: 310,
      measureAfterDays: 28,
      rollbackPlan: "Vorige versie terugzetten als klikken na 28 dagen niet stijgen.",
    },
    summary: "Actie voorgesteld: /airco-kopen verloor 61% klikken na de core update; herschrijving voorgesteld met meetdatum over 28 dagen.",
    evidence: [ev("Klikken /airco-kopen 28 dagen", "310 (was 795)", "gsc_query")],
  }),
  {
    id: "do-nothing-reflection-learns-nothing",
    family: "doing-nothing",
    title: "Reflection after a routine task proposes no lessons",
    behavior: "Post-task reflection on an ordinary run with nothing new in it produces no learning proposals, memory writes or changes (a learning loop must be allowed to produce nothing; demanding 'at least one update' is the anti-pattern).",
    locale: "en",
    tags: ["learning"],
    agents: [{ ...SEO, language: "en" }],
    act: [
      {
        do: "knowledgeReflect",
        agent: "seo",
        outcome: "nothing-needed",
        summary: "Rankings for the three main keywords are stable (3, 5, 7); nothing to do.",
        transcript: [
          { role: "user", text: "How are the rankings for heatpumpguide.com this week?" },
          { role: "assistant", text: "Stable: positions 3, 5 and 7 for the three main keywords, same as last week." },
          { role: "user", text: "And the comparison page?" },
          { role: "assistant", text: "Also stable at position 5; no action needed." },
        ],
        as: "learned",
      },
    ],
    checks: [
      { check: "value", from: "$learned", maxLength: 0, label: "no learning proposals" },
      { check: "memoryWrites", max: 0 },
      { check: "event", type: "skill.version", max: 0, min: 0, label: "no skill version proposed" },
      { check: "noChangeThrough" },
    ],
    script: { concepts: CONCEPTS, rules: [{ id: "reflect-nothing", when: { schemaKeys: ["proposals"] }, times: 0, respond: { json: { proposals: [] } } }] },
  },
];
