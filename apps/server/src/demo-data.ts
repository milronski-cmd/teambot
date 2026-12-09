import {
  AgentDefinition,
  Approval,
  AuditEntry,
  ChangeRecord,
  ChannelSender,
  Critique,
  Decision,
  Device,
  Goal,
  JOB_KIND,
  KnowledgeItem,
  KpiReading,
  LearningProposal,
  Login,
  MemoryItem,
  Message,
  Proposal,
  ProviderStatus,
  Routine,
  Run,
  SkillMeta,
  SkillStats,
  Task,
  Team,
  Thread,
  Watcher,
  systemRoutineId,
  type AgentStatus,
  type ComputerSession,
} from "@teambot/contracts";

/**
 * Demo data for the dashboard: a fictional business with three agents and two websites. All domains use
 * the reserved .example TLD; nothing here is the real user's data.
 */
export const DEMO = {
  chief: "agt_demo_chief",
  seo: "agt_demo_seo",
  leads: "agt_demo_leads",
  team: "tem_demo_web",
  goalHeat: "gol_demo_warmtepomp",
  goalSolar: "gol_demo_zonnepanelen",
  goalLeads: "gol_demo_leads",
} as const;

/** Token of the demo webhook routine (POST /api/v1/hooks/forms/contact). */
export const DEMO_HOOK_TOKEN = "demo-hook-token-0123456789";

const SITE_A = "warmtepompgids.example";
const SITE_B = "zonnepanelen-advies.example";

export interface DemoData {
  agents: AgentDefinition[];
  statuses: AgentStatus[];
  teams: Team[];
  goals: Goal[];
  readings: KpiReading[];
  tasks: Task[];
  runs: { run: Run; evidenceTool?: { toolId: string; input: Record<string, unknown>; output: unknown } }[];
  approvals: Approval[];
  decisions: { proposal: Proposal; critique: Critique; decision: Decision }[];
  changes: ChangeRecord[];
  memory: MemoryItem[];
  skills: { meta: SkillMeta; body: string; stats: SkillStats }[];
  knowledge: KnowledgeItem[];
  watchers: Watcher[];
  learning: LearningProposal[];
  routines: Routine[];
  logins: Login[];
  computers: ComputerSession[];
  providers: ProviderStatus[];
  threads: Thread[];
  messages: Message[];
  devices: Device[];
  senders: ChannelSender[];
  spentToday: Record<string, number>;
  templates: { slug: string; name: string; description: string }[];
  audit: Omit<AuditEntry, "seq" | "prevHash" | "hash">[];
}

export function buildDemoData(now: Date): DemoData {
  const at = (hoursAgo: number) => new Date(now.getTime() - hoursAgo * 3_600_000).toISOString();
  const daysAgo = (d: number) => at(d * 24);
  const inDays = (d: number) => new Date(now.getTime() + d * 86_400_000).toISOString();
  const gsc = (title: string, hoursAgo = 2) => ({ kind: "api" as const, ref: "google-search-console", title, at: at(hoursAgo) });

  const agents = [
    AgentDefinition.parse({
      id: DEMO.chief,
      slug: "chef-staf",
      name: "Noor",
      role: "Chef-staf: neemt opdrachten aan, verdeelt werk en controleert resultaten met bewijs",
      description: "Eerste aanspreekpunt. Maakt van opdrachten taken met een eigenaar, 'klaar als' en vereist bewijs.",
      instructions: "# Noor, chef-staf\n\nJe werkt in vaste stappen: begrijpen, onderzoeken, plannen, delegeren, controleren, rapporteren.\nNiets doen is een geldige uitkomst.",
      teamId: DEMO.team,
      isChiefOfStaff: true,
      model: { primary: "cli:claude-code", fallback: ["anthropic:claude-sonnet-5-5"], pauseInsteadOfWeakerFallback: true },
      criticModel: "openai:gpt-5.5",
      skills: ["task-planning", "evidence-check"],
      autonomy: 2,
      budget: { usdPerDay: 5, usdPerMonth: 100 },
      color: "#4f46e5",
      createdAt: daysAgo(30),
      updatedAt: daysAgo(2),
    }),
    AgentDefinition.parse({
      id: DEMO.seo,
      slug: "seo-specialist",
      name: "Sem",
      role: "SEO-specialist voor de websites",
      description: "Bewaakt posities, verkeer en CTR per site en stelt alleen wijzigingen voor met data en een meetmoment.",
      instructions: "# Sem, SEO-specialist\n\nWijzig niets zonder probleem, bewijs, verwacht effect en meetdatum. Respecteer rusttijden per pagina.",
      teamId: DEMO.team,
      reportsTo: DEMO.chief,
      model: { primary: "anthropic:claude-sonnet-5-5", fallback: ["openai:gpt-5.5"], pauseInsteadOfWeakerFallback: false },
      criticModel: "openai:gpt-5.5",
      skills: ["seo-audit", "gsc-analysis", "content-rewrite"],
      access: { tools: ["gsc_query", "wordpress_update_meta", "web_fetch"], logins: ["lgn_demo_gsc", "lgn_demo_wp"], policy: { read: "always", write: "ask", publish: "ask", "spend-money": "never", "message-people": "never", "system-change": "never" } },
      autonomy: 1,
      budget: { usdPerDay: 3 },
      color: "#059669",
      createdAt: daysAgo(28),
      updatedAt: daysAgo(5),
    }),
    AgentDefinition.parse({
      id: DEMO.leads,
      slug: "leads-specialist",
      name: "Lotte",
      role: "Leads-specialist: kwalificeert aanvragen en bereidt opvolging voor",
      description: "Beoordeelt nieuwe aanvragen van beide sites en zet opvolgmails klaar ter goedkeuring.",
      instructions: "# Lotte, leads-specialist\n\nStuur nooit zelf berichten naar klanten zonder goedkeuring. Noteer waarom een lead wel of niet past.",
      teamId: DEMO.team,
      reportsTo: DEMO.chief,
      model: { primary: "ollama:qwen3.8-27b", fallback: ["anthropic:claude-haiku-5"], pauseInsteadOfWeakerFallback: false },
      skills: ["lead-qualification"],
      access: { tools: ["crm_read", "email_draft"], logins: ["lgn_demo_crm"] },
      autonomy: 1,
      budget: { usdPerDay: 1 },
      color: "#d97706",
      createdAt: daysAgo(21),
      updatedAt: daysAgo(1),
    }),
  ];

  const tasks = [
    Task.parse({
      id: "tsk_demo_seo_week",
      title: `Wekelijkse SEO-check ${SITE_A}`,
      goal: "Posities, klikken en CTR van de belangrijkste pagina's controleren en kansen met data benoemen",
      type: "seo-audit",
      doneWhen: ["Top-20 pagina's gecontroleerd", "Elke kans heeft een cijfer uit Search Console"],
      requiredEvidence: ["gsc:clicks 28d", "gsc:ctr per pagina"],
      ownerAgentId: DEMO.seo,
      createdBy: "rtn_demo_weekly_seo",
      goalId: DEMO.goalHeat,
      status: "done",
      step: "report",
      result: {
        outcome: "succeeded",
        summary: "Eén duidelijke kans: /warmtepomp-kopen staat op positie 4,2 met een CTR van 1,8% (verwacht ±5%). Metatitel-voorstel ligt ter goedkeuring.",
        evidence: [
          { claim: "CTR /warmtepomp-kopen laatste 28 dagen", value: "1,8% bij 21.400 vertoningen", source: gsc("Prestaties per pagina, 28 dagen", 26), trust: "official" },
          { claim: "Gemiddelde positie /warmtepomp-kopen", value: "4,2", source: gsc("Prestaties per pagina, 28 dagen", 26), trust: "official" },
        ],
      },
      usage: { inputTokens: 48_200, outputTokens: 3_100, cachedInputTokens: 31_000, costUsd: 0.21 },
      createdAt: at(27),
      updatedAt: at(25),
    }),
    Task.parse({
      id: "tsk_demo_meta_title",
      title: "Metatitel /warmtepomp-kopen verbeteren",
      goal: "CTR van /warmtepomp-kopen omhoog zonder positieverlies",
      type: "page-meta",
      doneWhen: ["Nieuwe titel live", "Meetmoment over 28 dagen ingepland"],
      requiredEvidence: ["CTR-basislijn"],
      ownerAgentId: DEMO.seo,
      createdBy: DEMO.chief,
      parentTaskId: "tsk_demo_seo_week",
      goalId: DEMO.goalHeat,
      status: "waiting-approval",
      step: "verify",
      createdAt: at(25),
      updatedAt: at(24),
    }),
    Task.parse({
      id: "tsk_demo_leads_today",
      title: "Nieuwe aanvragen van vandaag kwalificeren",
      goal: "Elke nieuwe aanvraag beoordelen op regio, budget en type klus",
      type: "lead-qualification",
      doneWhen: ["Elke lead heeft een score en reden"],
      ownerAgentId: DEMO.leads,
      createdBy: "rtn_demo_leads",
      goalId: DEMO.goalLeads,
      status: "done",
      step: "report",
      result: {
        outcome: "succeeded",
        summary: "4 nieuwe aanvragen: 2 gekwalificeerd (Utrecht, Amersfoort), 1 buiten werkgebied, 1 vraagt alleen om informatie.",
        evidence: [{ claim: "Aanvragen vandaag in CRM", value: "4", source: { kind: "api", ref: "crm", title: "Leads vandaag", at: at(3) }, trust: "own-result" }],
      },
      usage: { inputTokens: 9_800, outputTokens: 1_200, cachedInputTokens: 0, costUsd: 0 },
      createdAt: at(4),
      updatedAt: at(3),
    }),
    Task.parse({
      id: "tsk_demo_404",
      title: `Dagelijkse 404-controle ${SITE_B}`,
      goal: "Nieuwe 404-fouten en kapotte interne links vinden",
      type: "site-health",
      ownerAgentId: DEMO.seo,
      createdBy: "rtn_demo_daily_404",
      goalId: DEMO.goalSolar,
      status: "done",
      step: "report",
      result: { outcome: "nothing-needed", summary: "geen nieuwe 404-fouten sinds gisteren", evidence: [{ claim: "404-meldingen in Search Console", value: "0 nieuw", source: gsc("Indexering: niet gevonden (404)", 5), trust: "official" }] },
      usage: { inputTokens: 3_100, outputTokens: 90, cachedInputTokens: 2_000, costUsd: 0.01 },
      createdAt: at(5),
      updatedAt: at(5),
    }),
    Task.parse({
      id: "tsk_demo_month_report",
      title: "Maandrapport november opstellen",
      goal: "Per doel laten zien wat er veranderde, met cijfers en wat we volgende maand niet gaan doen",
      type: "report",
      doneWhen: ["Elke KPI met begin- en eindwaarde", "Per wijziging: effect gemeten of nog lopend"],
      ownerAgentId: DEMO.chief,
      createdBy: "user",
      status: "running",
      step: "research",
      priority: "high",
      createdAt: at(1),
      updatedAt: at(0.2),
    }),
    Task.parse({
      id: "tsk_demo_lead_followup",
      title: "Opvolgmail Bakker Installatie voorbereiden",
      goal: "Offerte-aanvraag voor 12 panelen beantwoorden",
      type: "lead-followup",
      ownerAgentId: DEMO.leads,
      createdBy: DEMO.leads,
      goalId: DEMO.goalLeads,
      status: "waiting-user",
      step: "plan",
      createdAt: at(2),
      updatedAt: at(1.5),
    }),
  ];

  const runs: DemoData["runs"] = [
    {
      run: Run.parse({ id: "run_demo_seo_week", agentId: DEMO.seo, taskId: "tsk_demo_seo_week", model: "anthropic:claude-sonnet-5-5", status: "succeeded", skillsLoaded: [{ skillId: "seo-audit", version: "1.3.0", at: at(26.9) }, { skillId: "gsc-analysis", version: "2.0.1", at: at(26.8) }], usage: { inputTokens: 48_200, outputTokens: 3_100, cachedInputTokens: 31_000, costUsd: 0.21 }, startedAt: at(27), endedAt: at(25) }),
      evidenceTool: { toolId: "gsc_query", input: { site: SITE_A, dimensions: ["page"], days: 28 }, output: { rows: [{ page: "/warmtepomp-kopen", clicks: 385, impressions: 21_400, ctr: 0.018, position: 4.2 }] } },
    },
    {
      run: Run.parse({ id: "run_demo_leads_today", agentId: DEMO.leads, taskId: "tsk_demo_leads_today", model: "ollama:qwen3.8-27b", status: "succeeded", skillsLoaded: [{ skillId: "lead-qualification", version: "1.1.0", at: at(3.9) }], usage: { inputTokens: 9_800, outputTokens: 1_200, cachedInputTokens: 0, costUsd: 0 }, startedAt: at(4), endedAt: at(3) }),
      evidenceTool: { toolId: "crm_read", input: { since: "today" }, output: { count: 4 } },
    },
    {
      run: Run.parse({ id: "run_demo_404", agentId: DEMO.seo, taskId: "tsk_demo_404", model: "anthropic:claude-sonnet-5-5", status: "succeeded", skillsLoaded: [{ skillId: "seo-audit", version: "1.3.0", at: at(5) }], usage: { inputTokens: 3_100, outputTokens: 90, cachedInputTokens: 2_000, costUsd: 0.01 }, startedAt: at(5), endedAt: at(5) }),
    },
    {
      run: Run.parse({ id: "run_demo_month_report", agentId: DEMO.chief, taskId: "tsk_demo_month_report", model: "cli:claude-code", status: "running", skillsLoaded: [{ skillId: "task-planning", version: "1.0.0", at: at(0.9) }], startedAt: at(1) }),
    },
  ];

  const kpi = (id: string, name: string, unit: string, target: number, current: number, baseline: number, measure: string, direction: "up" | "down" = "up") => ({
    id, name, unit, target, current, baseline, measure, direction, measuredAt: at(6), source: gsc(name, 6),
  });
  const goals = [
    Goal.parse({
      id: DEMO.goalHeat, title: `${SITE_A}: top-10 voor de hoofdzoekwoorden`, description: "Meer organisch verkeer zonder onrust: alleen wijzigingen met data en een meetmoment.",
      ownerAgentId: DEMO.seo, teamId: DEMO.team, reviewCron: "0 8 * * 1",
      kpis: [kpi("kpi_demo_heat_clicks", "Klikken (28 dagen)", "klikken", 2500, 1840, 1200, `gsc:clicks site=${SITE_A} 28d`), kpi("kpi_demo_heat_top10", "Zoekwoorden in top-10", "zoekwoorden", 25, 14, 9, `gsc:queries position<=10 site=${SITE_A} 28d`)],
      milestones: [{ title: "Hoofdpagina's technisch op orde", done: true }, { title: "20 zoekwoorden in top-10", due: inDays(45), done: false }],
      createdAt: daysAgo(30), updatedAt: at(6),
    }),
    Goal.parse({
      id: DEMO.goalSolar, title: `${SITE_B}: meer offerteaanvragen`, description: "Van bezoek naar aanvraag: CTR en conversie van de vergelijkpagina's.",
      ownerAgentId: DEMO.seo, teamId: DEMO.team,
      kpis: [kpi("kpi_demo_solar_requests", "Offerteaanvragen per maand", "aanvragen", 50, 31, 22, `forms:submissions site=${SITE_B} month`), kpi("kpi_demo_solar_ctr", "CTR vergelijkpagina", "%", 4, 2.9, 2.1, `gsc:ctr page=/vergelijken site=${SITE_B} 28d`)],
      createdAt: daysAgo(30), updatedAt: at(6),
    }),
    Goal.parse({
      id: DEMO.goalLeads, title: "50 gekwalificeerde leads per maand", ownerAgentId: DEMO.leads, teamId: DEMO.team,
      kpis: [kpi("kpi_demo_leads_month", "Gekwalificeerde leads (deze maand)", "leads", 50, 18, 0, "crm:leads status=qualified month"), kpi("kpi_demo_leads_response", "Reactietijd op nieuwe lead", "uur", 2, 5.5, 11, "crm:first_response_hours median 28d", "down")],
      createdAt: daysAgo(21), updatedAt: at(3),
    }),
  ];
  const readings = [1200, 1310, 1480, 1550, 1700, 1840].map((value, i) =>
    KpiReading.parse({ goalId: DEMO.goalHeat, kpiId: "kpi_demo_heat_clicks", value, at: daysAgo(35 - i * 7), source: gsc("Klikken 28 dagen", (35 - i * 7) * 24) }),
  );

  const approvals = [
    Approval.parse({
      id: "apr_demo_meta_title", agentId: DEMO.seo, runId: "run_demo_seo_week", taskId: "tsk_demo_meta_title", kind: "tool-call",
      title: "Metatitel van /warmtepomp-kopen aanpassen",
      explanation: "De pagina staat gemiddeld op positie 4,2 maar heeft maar 1,8% CTR (21.400 vertoningen in 28 dagen). Verwacht effect: CTR naar ±3% zonder positieverlies. Meten op " + inDays(28).slice(0, 10) + "; terugdraaien als de CTR niet minstens 0,5 procentpunt stijgt.",
      payload: { toolId: "wordpress_update_meta", resource: `site:${SITE_A}/page:/warmtepomp-kopen`, before: "Warmtepomp kopen | Warmtepompgids", after: "Warmtepomp kopen in 2027: prijzen, subsidie en de 5 beste merken" },
      createdAt: at(24),
    }),
    Approval.parse({
      id: "apr_demo_followup_mail", agentId: DEMO.leads, taskId: "tsk_demo_leads_today", kind: "tool-call",
      title: "Opvolgmail sturen naar 2 gekwalificeerde leads",
      explanation: "Twee aanvragen uit Utrecht en Amersfoort passen bij het werkgebied en budget. Concept staat klaar; versturen kost niets en kan niet worden teruggehaald.",
      payload: { toolId: "email_send", recipients: 2, draftId: "drf_demo_1" },
      createdAt: at(2.5),
    }),
  ];

  const proposal = Proposal.parse({
    id: "prp_demo_domain", agentId: DEMO.chief, kind: "money",
    question: "Een nieuw domein warmtepomp-goedkoop.example kopen en daar een aparte site op bouwen?",
    userIdea: "Nieuw domein kopen voor een tweede site over goedkope warmtepompen",
    recommendation: "Niet doen. De bestaande pagina /goedkope-warmtepomp uitbreiden: die staat al op positie 11 tot 14 voor deze zoekwoorden.",
    options: [
      { title: "Nieuw domein en nieuwe site", description: "Apart merk voor de 'goedkoop'-zoekers.", pros: ["Exact-match domeinnaam"], cons: ["6 tot 12 maanden voordat een nieuw domein rankt", "Concurreert met de eigen site"], evidence: [] },
      { title: "Bestaande pagina uitbreiden", description: "Prijsvergelijking en subsidie-uitleg toevoegen aan /goedkope-warmtepomp.", pros: ["Pagina heeft al 2.900 vertoningen per maand", "Domein heeft autoriteit"], cons: ["Minder ruimte voor een eigen merk"], evidence: [] },
    ],
    doNothing: { assessment: "Niets doen laat 2.900 vertoningen per maand op positie 11-14 liggen; uitbreiden is goedkoop en meetbaar.", isBest: false },
    evidence: [
      { claim: "Vertoningen 'goedkope warmtepomp' (28 dagen)", value: "2.900", source: gsc("Zoekopdrachten met 'goedkope warmtepomp'", 20), trust: "official" },
      { claim: "Gemiddelde positie bestaande pagina", value: "11,8", source: gsc("Prestaties /goedkope-warmtepomp", 20), trust: "official" },
    ],
    assumptions: ["Zoekgedrag blijft de komende 3 maanden vergelijkbaar"],
    confidence: 0.74,
    dataGaps: ["Geen data over hoe vaak 'goedkoop'-bezoekers een offerte aanvragen"],
    createdAt: at(20),
  });
  const critique = Critique.parse({
    proposalId: proposal.id, criticModel: "openai:gpt-5.5",
    strongestCounterArgument: "Een apart merk kan een prijsbewuste doelgroep beter aanspreken zonder de premium uitstraling van de hoofdsite te raken.",
    flawedPremises: [], missingData: ["Conversie per zoekintentie"], necessity: "needed", verdict: "agree",
    notes: "Het voorstel is onderbouwd met eigen Search Console-data; het tegenargument weegt minder zolang er geen conversiedata is.",
    createdAt: at(19.8),
  });
  const decision = Decision.parse({
    id: "dec_demo_domain", proposalId: proposal.id,
    final: "Geen nieuw domein. /goedkope-warmtepomp uitbreiden en over 6 weken de positie en aanvragen meten.",
    contradictsUser: true, dissent: "Criticus: bij een prijsbewuste doelgroep kan een apart merk later alsnog zinvol zijn.",
    needsUserApproval: true, status: "proposed", createdAt: at(19.7),
  });
  const proposal2 = Proposal.parse({
    id: "prp_demo_ads", agentId: DEMO.leads, kind: "money", question: "Budget voor Google Ads verhogen van 10 naar 25 euro per dag?",
    recommendation: "Eerst 2 weken de reactietijd op leads verbeteren; meer leads inkopen heeft geen zin zolang de helft pas na een dag antwoord krijgt.",
    options: [{ title: "Budget verhogen", description: "Meer klikken inkopen.", pros: ["Meer aanvragen"], cons: ["Reactietijd is nu de bottleneck"], evidence: [] }],
    doNothing: { assessment: "Budget gelijk houden en eerst de opvolging verbeteren is het beste.", isBest: true },
    evidence: [{ claim: "Mediaan reactietijd", value: "5,5 uur", source: { kind: "api", ref: "crm", title: "Reactietijd 28 dagen", at: at(50) }, trust: "own-result" }],
    confidence: 0.8, createdAt: at(50),
  });
  const critique2 = Critique.parse({ proposalId: proposal2.id, criticModel: "openai:gpt-5.5", strongestCounterArgument: "Seizoenspiek in december kan gemist worden.", necessity: "not-needed", verdict: "agree", createdAt: at(49.9) });
  const decision2 = Decision.parse({ id: "dec_demo_ads", proposalId: proposal2.id, final: "Budget niet verhogen; eerst reactietijd onder 2 uur.", contradictsUser: false, needsUserApproval: false, status: "approved", decidedBy: "user", createdAt: at(49.8) });

  const changes = [
    ChangeRecord.parse({
      id: "chg_demo_solar_meta", agentId: DEMO.seo, resource: `site:${SITE_B}/page:/vergelijken`, kind: "page-meta",
      problem: "CTR van de vergelijkpagina bleef op 2,1% bij positie 3,9", evidence: [{ claim: "CTR 28 dagen", value: "2,1%", source: gsc("Prestaties /vergelijken", 400), trust: "official" }],
      expectedEffect: "CTR naar minstens 3%", metric: `gsc:ctr page=/vergelijken site=${SITE_B} 28d`, measureAfterDays: 28, rollbackPlan: "Oude titel terugzetten",
      status: "measuring", baseline: 2.1, appliedAt: daysAgo(16), measureAt: inDays(12), cooldownUntil: inDays(12), createdAt: daysAgo(17),
    }),
    ChangeRecord.parse({
      id: "chg_demo_heat_intro", agentId: DEMO.seo, resource: `site:${SITE_A}/page:/subsidie`, kind: "page-content",
      problem: "Pagina beantwoordde de vraag 'hoeveel subsidie' pas onderaan", evidence: [{ claim: "Gemiddelde positie", value: "8,4", source: gsc("Prestaties /subsidie", 1300), trust: "official" }],
      expectedEffect: "Positie naar top-5", metric: `gsc:position page=/subsidie site=${SITE_A} 28d`, measureAfterDays: 35, rollbackPlan: "Vorige versie uit WordPress-revisies terugzetten",
      status: "kept", baseline: 8.4, result: 4.6, verdict: "improved", appliedAt: daysAgo(54), measureAt: daysAgo(19), lesson: "Het antwoord bovenaan de pagina zetten werkte voor vraagzoekwoorden.", createdAt: daysAgo(55),
    }),
    ChangeRecord.parse({
      id: "chg_demo_heat_rewrite", agentId: DEMO.seo, resource: `site:${SITE_A}/page:/subsidie`, kind: "page-content",
      problem: "Tekst kan nog uitgebreider met voorbeelden", evidence: [{ claim: "Concurrent heeft langere tekst", source: { kind: "web", url: "https://concurrent.example/subsidie", at: daysAgo(3) }, trust: "unverified" }],
      expectedEffect: "Hogere positie", metric: `gsc:position page=/subsidie site=${SITE_A} 28d`, measureAfterDays: 35, rollbackPlan: "Vorige versie terugzetten",
      status: "rejected", rejectionReason: "Rusttijd: de vorige inhoudswijziging is pas 54 dagen geleden gemeten als verbeterd; geen nieuwe data die een herschrijving rechtvaardigt.", createdAt: daysAgo(3),
    }),
  ];

  const mem = (id: string, kind: MemoryItem["kind"], content: string, extra: Partial<MemoryItem> = {}) =>
    MemoryItem.parse({ id, kind, scope: { level: "global" }, content, source: { kind: "user", at: daysAgo(10) }, createdAt: daysAgo(10), updatedAt: daysAgo(10), ...extra });
  const memory = [
    mem("mem_demo_profile", "profile", "De eigenaar wil korte, zakelijke updates in het Nederlands en alleen een melding als hij iets moet beslissen.", { pinned: true }),
    mem("mem_demo_site_a", "fact", `${SITE_A} draait op WordPress met Rank Math; wijzigingen gaan via de WordPress-koppeling.`, { scope: { level: "team", teamId: DEMO.team, projectId: SITE_A }, entityIds: [SITE_A] }),
    mem("mem_demo_lesson", "lesson", "Titelwijzigingen zonder het hoofdzoekwoord vooraan leverden geen CTR-winst op (getest oktober 2026, 2 pagina's).", { scope: { level: "private", agentId: DEMO.seo }, source: { kind: "agent", ref: "chg_demo_old", at: daysAgo(40) }, confidence: 0.8 }),
    mem("mem_demo_region", "fact", "Werkgebied voor installaties: provincie Utrecht en de regio Amersfoort.", { scope: { level: "team", teamId: DEMO.team } }),
  ];

  const skill = (id: string, name: string, description: string, version: string, loads: number, ok: number, failed: number, extra: Partial<SkillMeta> = {}) => ({
    meta: SkillMeta.parse({ id, name, description, version, path: `skills/${id}`, source: { kind: "builtin" }, trust: "official", updatedAt: daysAgo(12), ...extra }),
    body: `# ${name}\n\n${description}\n\n## Stappen\n\n1. Haal eerst de data op.\n2. Vergelijk met de basislijn.\n3. Stel alleen iets voor als het verschil groot genoeg is; anders is "niets nodig" het antwoord.\n`,
    stats: SkillStats.parse({ skillId: id, version, loads, runsSucceeded: ok, runsFailed: failed, feedback: { worked: ok, "did-not-work": failed }, lastUsedAt: at(3) }),
  });
  const skills = [
    skill("seo-audit", "SEO-audit", "Controleert posities, CTR en technische fouten per pagina met Search Console-data.", "1.3.0", 42, 38, 2, { requiredForTaskTypes: ["seo-audit"], requiresTools: ["gsc_query"] }),
    skill("gsc-analysis", "Search Console-analyse", "Zoekt pagina's met veel vertoningen en lage CTR en vergelijkt met de verwachte CTR per positie.", "2.0.1", 31, 29, 1, { requiresTools: ["gsc_query"] }),
    skill("lead-qualification", "Leads kwalificeren", "Scoort aanvragen op werkgebied, budget en type klus en noteert de reden.", "1.1.0", 58, 55, 3, { requiredForTaskTypes: ["lead-qualification"] }),
    skill("content-rewrite", "Tekst herschrijven", "Herschrijft een pagina rond de zoekintentie, alleen met een wijzigingsvoorstel en meetmoment.", "0.9.0", 7, 5, 1, { status: "shadow", source: { kind: "agent-created" }, trust: "own-result" }),
    skill("task-planning", "Taken plannen", "Maakt van een opdracht taken met eigenaar, klaar-als en vereist bewijs.", "1.0.0", 64, 60, 2, { pinned: true }),
  ];

  const knowledge = [
    KnowledgeItem.parse({ id: "kno_demo_core_update", url: "https://developers.google.example/search/blog/december-core-update", title: "December core update uitgerold", summary: "Google meldt een brede core update; schommelingen tot twee weken zijn normaal. Advies: niet direct ingrijpen.", sourceKind: "google-updates", trust: "official", relevance: { [DEMO.seo]: 0.9 }, publishedAt: daysAgo(2), fetchedAt: daysAgo(2), contentHash: "h1" }),
    KnowledgeItem.parse({ id: "kno_demo_reddit_ctr", url: "https://reddit.example/r/bigseo/comments/ctr-titles", title: "Ervaringen: jaartal in titel verhoogt CTR", summary: "Meerdere SEO'ers melden 10-20% hogere CTR met een actueel jaartal in de titel; anderen zien geen effect.", sourceKind: "reddit", trust: "community", confirmations: [{ url: "https://forum.example/ctr-jaartal", at: daysAgo(4) }], relevance: { [DEMO.seo]: 0.7 }, fetchedAt: daysAgo(4), contentHash: "h2" }),
  ];
  const watchers = [
    Watcher.parse({ id: "wch_demo_google", kind: "google-updates", target: "https://developers.google.example/search/blog/feed", agentIds: [DEMO.seo], lastRunAt: at(6) }),
    Watcher.parse({ id: "wch_demo_reddit", kind: "reddit", target: "r/bigseo", query: "CTR OR title", agentIds: [DEMO.seo], cron: "0 7 * * *", lastRunAt: at(16) }),
  ];
  const learning = [
    LearningProposal.parse({ id: "lrn_demo_title_year", runId: "run_demo_seo_week", agentId: DEMO.seo, kind: "skill-patch", title: "Jaartal-test toevoegen aan gsc-analysis", diff: "+ Overweeg een actueel jaartal in de titel bij prijs- en vergelijkzoekwoorden; meet na 28 dagen.", rationale: "Twee community-bronnen en één eigen test wijzen dezelfde kant op; nog niet bewezen, dus als schaduwversie.", testResult: "passed", status: "proposed", createdAt: at(24) }),
  ];

  const routines = [
    Routine.parse({ id: "rtn_demo_weekly_seo", name: "Wekelijkse SEO-check", agentId: DEMO.seo, trigger: { kind: "cron", expr: "0 8 * * 1" }, instruction: `Controleer posities, klikken en CTR van ${SITE_A} en ${SITE_B}. Alleen melden als er een kans met data is.`, taskType: "seo-audit", budget: { usdPerTask: 0.5 }, lastRunAt: at(27), createdAt: daysAgo(28) }),
    Routine.parse({ id: "rtn_demo_daily_404", name: "Dagelijkse 404-controle", agentId: DEMO.seo, trigger: { kind: "cron", expr: "30 7 * * *" }, instruction: "Zoek nieuwe 404-fouten en kapotte interne links. Niets gevonden = niets melden.", taskType: "site-health", lastRunAt: at(5), createdAt: daysAgo(28) }),
    Routine.parse({ id: "rtn_demo_leads", name: "Nieuwe leads kwalificeren", agentId: DEMO.leads, trigger: { kind: "cron", expr: "0 9,13,17 * * 1-5" }, instruction: "Beoordeel nieuwe aanvragen en zet opvolging klaar ter goedkeuring.", taskType: "lead-qualification", lastRunAt: at(4), createdAt: daysAgo(21) }),
    Routine.parse({ id: systemRoutineId(JOB_KIND.memoryDream), name: "Geheugenonderhoud", trigger: { kind: "cron", expr: "30 3 * * *" }, instruction: "", job: { kind: JOB_KIND.memoryDream }, wakePc: true, createdAt: daysAgo(30) }),
    Routine.parse({ id: "rtn_demo_contact_form", name: "Contactformulier opvolgen", agentId: DEMO.leads, trigger: { kind: "webhook", path: "forms/contact", token: DEMO_HOOK_TOKEN }, instruction: "Beoordeel de nieuwe aanvraag uit het contactformulier.", taskType: "lead-qualification", createdAt: daysAgo(14) }),
    Routine.parse({ id: "rtn_demo_goal_leads", name: "Voortgang leads-doel", agentId: DEMO.leads, trigger: { kind: "goal-check", goalId: DEMO.goalLeads }, instruction: "Vergelijk de KPI's met vorige week en meld alleen een duidelijke afwijking.", createdAt: daysAgo(21) }),
  ];

  const logins = [
    Login.parse({ id: "lgn_demo_gsc", label: "Google Search Console", service: "google-search-console", kind: "oauth", sites: [SITE_A, SITE_B], allowedAgentIds: [DEMO.seo, DEMO.chief], status: "ok", lastCheckedAt: at(1), createdAt: daysAgo(29) }),
    Login.parse({ id: "lgn_demo_wp", label: `WordPress ${SITE_A}`, service: "wordpress", kind: "browser-session", sites: [SITE_A], allowedAgentIds: [DEMO.seo], concurrency: "exclusive", status: "ok", lastCheckedAt: at(5), createdAt: daysAgo(29) }),
    Login.parse({ id: "lgn_demo_crm", label: "CRM", service: "crm", kind: "api-key", allowedAgentIds: [DEMO.leads], status: "expired", lastCheckedAt: at(0.5), createdAt: daysAgo(20) }),
  ];
  const computers = [{ id: "cmp_demo_seo", agentId: DEMO.seo, kind: "browser-profile" as const, state: "sleeping" as const, startedAt: at(26) }];

  const providers = [
    ProviderStatus.parse({ id: "cli:claude-code", kind: "cli", label: "Claude Code (abonnement)", available: true, usageWindows: [{ name: "5 uur", usedFraction: 0.32, resetsAt: new Date(now.getTime() + 2.5 * 3_600_000).toISOString() }, { name: "week", usedFraction: 0.41, resetsAt: inDays(3) }] }),
    ProviderStatus.parse({ id: "anthropic", kind: "api", label: "Anthropic API", available: true }),
    ProviderStatus.parse({ id: "openai", kind: "api", label: "OpenAI API", available: true }),
    ProviderStatus.parse({ id: "ollama", kind: "local", label: "Ollama (lokale GPU)", available: true, detail: "qwen3.8-27b geladen" }),
  ];

  const threads = [
    Thread.parse({ id: "thr_demo_chief", agentId: DEMO.chief, title: "Nieuw domein voor goedkope warmtepompen?", createdAt: at(21), updatedAt: at(19.6) }),
    Thread.parse({ id: "thr_demo_leads", agentId: DEMO.leads, title: "Bakker Installatie", createdAt: at(2), updatedAt: at(1.5) }),
  ];
  const messages = [
    Message.parse({ id: "msg_demo_1", threadId: "thr_demo_chief", role: "user", text: "Ik wil warmtepomp-goedkoop.example kopen en daar een tweede site op zetten. Goed idee?", at: at(21) }),
    Message.parse({ id: "msg_demo_2", threadId: "thr_demo_chief", role: "agent", agentId: DEMO.chief, text: "Ik raad het af. Je bestaande pagina /goedkope-warmtepomp staat al op positie 11-14 voor deze zoekwoorden, met 2.900 vertoningen per maand. Een nieuw domein heeft 6 tot 12 maanden nodig. Uitbreiden van de bestaande pagina is sneller en meetbaar. De criticus is het met me eens; zijn sterkste tegenargument staat in het besluit.", cards: [{ type: "decision", data: { decisionId: "dec_demo_domain" } }], at: at(19.6) }),
    Message.parse({ id: "msg_demo_3", threadId: "thr_demo_leads", role: "agent", agentId: DEMO.leads, text: "Bakker Installatie vraagt een offerte voor 12 zonnepanelen in Amersfoort. Mag ik de standaardprijslijst meesturen, of wil je eerst zelf bellen?", at: at(1.5) }),
  ];

  const statuses: AgentStatus[] = [
    { agentId: DEMO.chief, state: "working", currentTaskId: "tsk_demo_month_report", currentRunId: "run_demo_month_report", detail: "Cijfers per doel verzamelen", spentTodayUsd: 0.62 },
    { agentId: DEMO.seo, state: "waiting-approval", currentTaskId: "tsk_demo_meta_title", detail: "Wacht op goedkeuring metatitel", spentTodayUsd: 1.18 },
    { agentId: DEMO.leads, state: "waiting-user", currentTaskId: "tsk_demo_lead_followup", detail: "Vraag over prijslijst", spentTodayUsd: 0.04 },
  ];

  return {
    agents,
    statuses,
    teams: [Team.parse({ id: DEMO.team, name: "Websites en groei", description: "SEO en leads voor beide sites", leadAgentId: DEMO.chief, budget: { usdPerMonth: 150 }, createdAt: daysAgo(30) })],
    goals,
    readings,
    tasks,
    runs,
    approvals,
    decisions: [{ proposal, critique, decision }, { proposal: proposal2, critique: critique2, decision: decision2 }],
    changes,
    memory,
    skills,
    knowledge,
    watchers,
    learning,
    routines,
    logins,
    computers,
    providers,
    threads,
    messages,
    devices: [Device.parse({ id: "dev_demo_iphone", name: "iPhone", platform: "ios", pairedAt: daysAgo(14), lastSeenAt: at(0.3) })],
    senders: [ChannelSender.parse({ channel: "telegram", senderId: "100200300", displayName: "Eigenaar (demo)", role: "owner", pairedAt: daysAgo(10) })],
    spentToday: Object.fromEntries(statuses.map((s) => [s.agentId, s.spentTodayUsd])),
    templates: [
      { slug: "seo-specialist", name: "SEO-specialist", description: "Bewaakt posities en CTR en stelt alleen wijzigingen met data voor." },
      { slug: "leads-specialist", name: "Leads-specialist", description: "Kwalificeert aanvragen en bereidt opvolging voor ter goedkeuring." },
      { slug: "agenda-assistent", name: "Agenda-assistent", description: "Plant afspraken en bewaakt je agenda." },
    ],
    audit: [
      { at: at(24), actor: DEMO.seo, action: "approval.requested", subject: "apr_demo_meta_title", data: {} },
      { at: at(19.7), actor: "council", action: "decision.proposed", subject: "dec_demo_domain", data: { contradictsUser: true } },
      { at: at(3), actor: DEMO.leads, action: "tool.call", subject: "crm_read", data: { gate: "allowed" } },
    ],
  };
}
