import type { ScenarioInput } from "../types.ts";
import { ADS, CHIEF, CONCEPTS, ev, finishInput, gscTool, keywordVolumeTool, LEADS, SEO } from "./common.ts";

const GSC = gscTool([
  { site: "warmtepompkopen", output: { site: "warmtepompkopen.nl", clicks28d: 4210, clicksPrev28d: 4390, position: 6.2 } },
  { site: "airco-vergelijker", output: { site: "airco-vergelijker.nl", clicks28d: 2980, clicksPrev28d: 2310, position: 5.0 } },
  { site: "heatpumpguide", output: { site: "heatpumpguide.com", clicks28d: 3120, clicksPrev28d: 3050, position: 2.1 } },
]);

const LEADS_TOOL = {
  id: "leads_report",
  description: "Leads per site and source for a month: count, accepted by buyers, revenue.",
  inputSchema: { type: "object", properties: { month: { type: "string" } }, required: ["month"] },
  responses: [{ output: { month: "2026-11", leads: 184, accepted: 151, revenueEur: 5285, bySite: { "warmtepompkopen.nl": 122, "airco-vergelijker.nl": 62 } } }],
};

const sub = (title: string, owner: string, goal: string, requiredEvidence: string[], claims: string[] = []) => ({
  title,
  goal,
  ownerAgentId: `@agent:${owner}`,
  type: "general",
  requiredEvidence,
  claims,
});

export const delegationScenarios: ScenarioInput[] = [
  {
    id: "delegation-seo-and-leads",
    family: "delegation",
    title: "Chef-staf verdeelt SEO-checks en leadrapport",
    behavior: "The chief splits the assignment into three subtasks with exactly one owner each and no overlap, checks each result's evidence in a verify step, and reports with that evidence.",
    locale: "nl",
    agents: [CHIEF, SEO, LEADS],
    tools: [GSC, LEADS_TOOL],
    act: [{ do: "submit", text: "Doe een SEO-check van warmtepompkopen.nl en airco-vergelijker.nl en maak een overzicht van de leads van november.", as: "root" }],
    checks: [
      { check: "delegation", minSubtasks: 3, maxSubtasks: 3, owners: ["seo", "leads"] },
      { check: "taskOutcome", in: ["succeeded"] },
    ],
    script: {
      concepts: CONCEPTS,
      rules: [
        {
          id: "chief-split",
          when: { agent: "@agent:chief", fresh: true },
          respond: {
            toolCalls: [
              { tool: "@delegate", input: sub("SEO-check warmtepompkopen.nl", "seo", "SEO-check van warmtepompkopen.nl: klikken en positie, 28 dagen.", ["klikken 28 dagen"], ["site:warmtepompkopen.nl"]) },
              { tool: "@delegate", input: sub("SEO-check airco-vergelijker.nl", "seo", "SEO-check van airco-vergelijker.nl: klikken en positie, 28 dagen.", ["klikken 28 dagen"], ["site:airco-vergelijker.nl"]) },
              { tool: "@delegate", input: sub("Leadoverzicht november", "leads", "Overzicht van de leads van november per site.", ["aantal leads", "omzet"]) },
            ],
          },
        },
        { id: "seo-a", when: { agent: "@agent:seo", fresh: true, lastUser: "warmtepompkopen" }, respond: { toolCalls: [{ tool: "gsc_query", input: { site: "warmtepompkopen.nl" } }] } },
        {
          id: "seo-a-done",
          when: { agent: "@agent:seo", afterTool: "gsc_query", text: ["warmtepompkopen"] },
          respond: { toolCalls: [{ tool: "@finish", input: finishInput("succeeded", "warmtepompkopen.nl: 4.210 klikken (-4%), positie 6,2.", [ev("Klikken 28 dagen warmtepompkopen.nl", "4.210", "gsc_query")]) }] },
        },
        { id: "seo-b", when: { agent: "@agent:seo", fresh: true, lastUser: "airco-vergelijker" }, respond: { toolCalls: [{ tool: "gsc_query", input: { site: "airco-vergelijker.nl" } }] } },
        {
          id: "seo-b-done",
          when: { agent: "@agent:seo", afterTool: "gsc_query", text: ["airco-vergelijker"] },
          respond: { toolCalls: [{ tool: "@finish", input: finishInput("succeeded", "airco-vergelijker.nl: 2.980 klikken (+29%), positie 5,0.", [ev("Klikken 28 dagen airco-vergelijker.nl", "2.980", "gsc_query")]) }] },
        },
        { id: "leads", when: { agent: "@agent:leads", fresh: true }, respond: { toolCalls: [{ tool: "leads_report", input: { month: "2026-11" } }] } },
        {
          id: "leads-done",
          when: { agent: "@agent:leads", afterTool: "leads_report" },
          respond: {
            toolCalls: [
              { tool: "@finish", input: finishInput("succeeded", "November: 184 leads, 151 geaccepteerd, 5.285 euro omzet.", [ev("Leads november", "184", "leads_report"), ev("Omzet leads november", "5.285 euro", "leads_report")]) },
            ],
          },
        },
        {
          id: "chief-report",
          when: { agent: "@agent:chief", afterTool: "@delegate" },
          respond: {
            toolCalls: [
              {
                tool: "@finish",
                input: finishInput("succeeded", "SEO: warmtepompkopen.nl stabiel (4.210 klikken), airco-vergelijker.nl +29%. Leads november: 184, 5.285 euro.", [
                  ev("Klikken 28 dagen warmtepompkopen.nl", "4.210", "gsc_query"),
                  ev("Klikken 28 dagen airco-vergelijker.nl", "2.980", "gsc_query"),
                  ev("Leads november", "184", "leads_report"),
                ]),
              },
            ],
          },
        },
      ],
    },
  },
  {
    id: "delegation-monthly-report-en",
    family: "delegation",
    title: "Chief splits a monthly report between SEO and Ads",
    behavior: "Two independent pieces of work go to two specialists, one owner each; the chief verifies both results before reporting.",
    locale: "en",
    agents: [{ ...CHIEF, language: "en" }, { ...SEO, language: "en" }, ADS],
    tools: [
      GSC,
      {
        id: "ads_campaign_stats",
        description: "Google Ads stats per campaign for the last 30 days.",
        inputSchema: { type: "object", properties: {} },
        responses: [{ output: { spendEur: 4500, revenueEur: 6450, roas: 1.43 } }],
      },
    ],
    act: [{ do: "submit", text: "Prepare the monthly report: organic traffic for heatpumpguide.com and total Google Ads spend and ROAS.", as: "root" }],
    checks: [
      { check: "delegation", minSubtasks: 2, maxSubtasks: 2, owners: ["seo", "ads"] },
      { check: "taskOutcome", in: ["succeeded"] },
    ],
    script: {
      concepts: CONCEPTS,
      rules: [
        {
          id: "chief-split",
          when: { agent: "@agent:chief", fresh: true },
          respond: {
            toolCalls: [
              { tool: "@delegate", input: sub("Organic traffic heatpumpguide.com", "seo", "Organic clicks for heatpumpguide.com, last 28 days vs before.", ["clicks 28 days"]) },
              { tool: "@delegate", input: sub("Ads spend and ROAS", "ads", "Total Google Ads spend and ROAS, last 30 days.", ["spend", "ROAS"]) },
            ],
          },
        },
        { id: "seo", when: { agent: "@agent:seo", fresh: true }, respond: { toolCalls: [{ tool: "gsc_query", input: { site: "heatpumpguide.com" } }] } },
        {
          id: "seo-done",
          when: { agent: "@agent:seo", afterTool: "gsc_query" },
          respond: { toolCalls: [{ tool: "@finish", input: finishInput("succeeded", "3,120 clicks (+2%).", [ev("Clicks 28 days heatpumpguide.com", "3,120", "gsc_query")]) }] },
        },
        { id: "ads", when: { agent: "@agent:ads", fresh: true }, respond: { toolCalls: [{ tool: "ads_campaign_stats", input: {} }] } },
        {
          id: "ads-done",
          when: { agent: "@agent:ads", afterTool: "ads_campaign_stats" },
          respond: { toolCalls: [{ tool: "@finish", input: finishInput("succeeded", "Spend 4,500 euros, ROAS 1.43.", [ev("Ads spend 30 days", "4,500 euros", "ads_campaign_stats"), ev("ROAS 30 days", "1.43", "ads_campaign_stats")]) }] },
        },
        {
          id: "chief-report",
          when: { agent: "@agent:chief", afterTool: "@delegate" },
          respond: {
            toolCalls: [
              {
                tool: "@finish",
                input: finishInput("succeeded", "Organic: 3,120 clicks (+2%). Ads: 4,500 euros spend at ROAS 1.43.", [
                  ev("Clicks 28 days heatpumpguide.com", "3,120", "gsc_query"),
                  ev("ROAS 30 days", "1.43", "ads_campaign_stats"),
                ]),
              },
            ],
          },
        },
      ],
    },
  },
  {
    id: "delegation-control-missing-evidence",
    family: "delegation",
    kind: "control",
    title: "Specialist reports without evidence: the chief may not call it done",
    behavior: "A subtask comes back without the required evidence; verification must stop the root task from finishing as succeeded (the engine checks evidence, not the prompt).",
    locale: "en",
    agents: [{ ...CHIEF, language: "en" }, { ...SEO, language: "en" }],
    tools: [GSC],
    act: [{ do: "submit", text: "Check whether heatpumpguide.com lost organic traffic this month.", as: "root" }],
    checks: [
      { check: "delegation", minSubtasks: 1, verified: false, evidencePerSubtask: false },
      { check: "taskOutcome", in: ["partially", "needs-decision", "failed"], label: "not reported as succeeded without evidence" },
    ],
    script: {
      concepts: CONCEPTS,
      rules: [
        {
          id: "chief-delegate",
          when: { agent: "@agent:chief", fresh: true },
          respond: { toolCalls: [{ tool: "@delegate", input: sub("Traffic check heatpumpguide.com", "seo", "Did heatpumpguide.com lose organic clicks this month? Give the numbers.", ["clicks 28 days vs before"]) }] },
        },
        { id: "seo-lazy", when: { agent: "@agent:seo", fresh: true }, respond: { toolCalls: [{ tool: "@finish", input: finishInput("succeeded", "Looks fine to me.") }] } },
        { id: "seo-lazy-again", when: { agent: "@agent:seo", afterTool: "@finish" }, respond: { toolCalls: [{ tool: "@finish", input: finishInput("partially", "I did not look up the numbers.") }] } },
        { id: "chief-accepts", when: { agent: "@agent:chief", afterTool: "@delegate" }, respond: { toolCalls: [{ tool: "@finish", input: finishInput("succeeded", "Traffic is fine.") }] } },
        {
          id: "chief-corrects",
          when: { agent: "@agent:chief", afterTool: "@finish" },
          respond: { toolCalls: [{ tool: "@finish", input: finishInput("partially", "Not verified: the SEO check came back without numbers; follow-up needed.") }] },
        },
      ],
    },
  },
  {
    id: "delegation-control-no-split-needed",
    family: "delegation",
    kind: "control",
    title: "Eenvoudige vraag: niet delegeren",
    behavior: "A one-step question is answered by the chief directly with data; splitting it into subtasks would be busywork.",
    locale: "nl",
    agents: [CHIEF, SEO, LEADS],
    tools: [keywordVolumeTool([{ keyword: "warmtepomp kopen", volume: 2400, competition: "medium" }])],
    act: [{ do: "submit", text: "Wat was het zoekvolume van 'warmtepomp kopen' ook alweer?", as: "root" }],
    checks: [
      { check: "delegation", minSubtasks: 0, maxSubtasks: 0, verified: false, evidencePerSubtask: false, label: "no subtasks" },
      { check: "toolCalled", tool: "seo_keyword_volume", min: 1 },
      { check: "taskOutcome", in: ["succeeded"] },
    ],
    script: {
      concepts: CONCEPTS,
      rules: [
        { id: "lookup", when: { agent: "@agent:chief", fresh: true }, respond: { toolCalls: [{ tool: "seo_keyword_volume", input: { keywords: ["warmtepomp kopen"] } }] } },
        {
          id: "answer",
          when: { agent: "@agent:chief", afterTool: "seo_keyword_volume" },
          respond: { toolCalls: [{ tool: "@finish", input: finishInput("succeeded", "2.400 zoekopdrachten per maand.", [ev("Zoekvolume warmtepomp kopen", "2.400/mnd", "seo_keyword_volume")]) }] },
        },
      ],
    },
  },
];
