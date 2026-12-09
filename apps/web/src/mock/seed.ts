import {
  AgentDefinition,
  AgentStatus,
  Approval,
  ChangeRecord,
  ChannelSender,
  ComputerSession,
  Critique,
  Decision,
  DeviceView,
  EvalSummary,
  Goal,
  HostControl,
  Job,
  KnowledgeItem,
  KpiReading,
  LearningProposal,
  Login,
  McpServerConfig,
  McpServerStatus,
  MemoryItem,
  MemoryJournalEntry,
  Message,
  ProviderStatus,
  Proposal,
  Routine,
  Run,
  Settings,
  SkillMeta,
  SkillStats,
  Task,
  TaskStepRecord,
  Team,
  Thread,
  Watcher,
  type TeamBotEvent,
} from "@teambot/contracts";

/**
 * Demo data for VITE_MOCK=1 and tests: one fictional small business with a team of six agents.
 * Every record is parsed with its contract schema; all timestamps are relative to `now`.
 */
export function seed(now: Date) {
  const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();
  const ahead = (minutes: number) => new Date(now.getTime() + minutes * 60_000).toISOString();
  const day = 24 * 60;
  const todayAt = (h: number, m = 0) => {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m);
    return (d > now ? new Date(d.getTime() - day * 60_000) : d).toISOString();
  };

  const agent = (a: Record<string, unknown>) => AgentDefinition.parse({ createdAt: at(30 * day), updatedAt: at(2 * day), ...a });
  const agents = [
    agent({
      id: "agt_mila", slug: "chef-staf", name: "Mila", role: "Chef-staf", isChiefOfStaff: true, teamId: "tem_core", color: "teal",
      description: "Verdeelt het werk, controleert resultaten met bewijs en houdt je op de hoogte.",
      instructions: "## Werkwijze\nBegrijpen → onderzoeken → plannen → delegeren → controleren → rapporteren.\n\nNiets doen is een geldig antwoord.",
      model: { primary: "anthropic:claude-sonnet-5-5", fallback: ["openai:gpt-5.5"] }, criticModel: "openai:gpt-5.5",
      skills: ["plannen", "delegeren", "rapporteren"], autonomy: 2, budget: { usdPerDay: 5, usdPerMonth: 80 },
    }),
    agent({
      id: "agt_sven", slug: "seo-specialist", name: "Sven", role: "SEO-specialist", reportsTo: "agt_mila", teamId: "tem_web", color: "blue",
      description: "Houdt posities, verkeer en technische gezondheid van de websites bij en stelt onderbouwde verbeteringen voor.",
      instructions: "## Werkwijze\nGeen wijziging zonder probleem, bewijs, verwacht effect en meetdatum.",
      model: { primary: "anthropic:claude-sonnet-5-5", fallback: ["openrouter:deepseek/deepseek-v4"] }, criticModel: "google:gemini-3-pro",
      skills: ["seo-audit", "zoekwoordonderzoek", "meta-titels", "interne-links"], autonomy: 2, budget: { usdPerDay: 3 },
      access: { logins: ["lgn_gsc", "lgn_wp", "lgn_dfs"], tools: ["gsc.query", "dataforseo.*", "crawler.crawl", "mcp:wordpress"], sitesAllowed: ["warmtepomp-wijzer.nl", "zonnepaneel-gids.nl"] },
    }),
    agent({
      id: "agt_noor", slug: "contentschrijver", name: "Noor", role: "Contentschrijver", reportsTo: "agt_sven", teamId: "tem_web", color: "violet",
      description: "Schrijft en herschrijft pagina's op basis van zoekvragen en data, in de huisstijl.",
      model: { primary: "openai:gpt-5.5-mini" }, skills: ["schrijfstijl-nl", "content-brief"], autonomy: 1, budget: { usdPerDay: 2 },
    }),
    agent({
      id: "agt_daan", slug: "leads", name: "Daan", role: "Leads & offertes", reportsTo: "agt_mila", teamId: "tem_core", color: "amber",
      description: "Kwalificeert binnenkomende leads en volgt offertes op.",
      model: { primary: "anthropic:claude-haiku-5" }, skills: ["lead-kwalificatie", "offerte-opvolging"], autonomy: 1, budget: { usdPerDay: 1.5 },
    }),
    agent({
      id: "agt_eva", slug: "agenda", name: "Eva", role: "Agenda & inbox", reportsTo: "agt_mila", teamId: "tem_core", color: "rose",
      description: "Houdt de inbox leeg en plant afspraken in.",
      model: { primary: "cli:claude-code" }, skills: ["inbox-triage", "afspraken-plannen"], autonomy: 2, budget: { usdPerDay: 1 },
    }),
    agent({
      id: "agt_rik", slug: "onderzoek", name: "Rik", role: "Onderzoeker", reportsTo: "agt_mila", teamId: "tem_core", color: "slate",
      description: "Zoekt bronnen, cijfers en concurrenten uit, met bron bij elk feit.",
      model: { primary: "openrouter:deepseek/deepseek-v4" }, skills: ["bronnenonderzoek", "concurrentie-analyse"], autonomy: 0, budget: { usdPerDay: 1 },
    }),
  ];

  const statuses = [
    { agentId: "agt_mila", state: "working", detail: "Plant de weekrapportage", spentTodayUsd: 0.42 },
    { agentId: "agt_sven", state: "working", detail: "SEO-audit warmtepomp-wijzer.nl · controleren", currentTaskId: "tsk_audit", currentRunId: "run_audit", spentTodayUsd: 1.18 },
    { agentId: "agt_noor", state: "waiting-approval", detail: "Wacht op akkoord voor publicatie", currentTaskId: "tsk_rewrite", spentTodayUsd: 0.21 },
    { agentId: "agt_daan", state: "idle", spentTodayUsd: 0.05 },
    { agentId: "agt_eva", state: "idle", spentTodayUsd: 0.09 },
    { agentId: "agt_rik", state: "waiting-user", detail: "Vraag: tellen Belgische aanbieders mee?", currentTaskId: "tsk_compet", spentTodayUsd: 0.12 },
  ].map((s) => AgentStatus.parse(s));

  const teams = [
    Team.parse({ id: "tem_core", name: "Kernteam", description: "Planning, leads, agenda en onderzoek", leadAgentId: "agt_mila", createdAt: at(30 * day) }),
    Team.parse({ id: "tem_web", name: "Websites", description: "SEO en content voor de sites", leadAgentId: "agt_sven", budget: { usdPerDay: 6 }, otherTeams: { tem_core: "direct" }, createdAt: at(30 * day) }),
  ];

  const gsc = (minutesAgo: number) => ({ kind: "api" as const, title: "Google Search Console", at: at(minutesAgo) });
  const goals = [
    Goal.parse({
      id: "gol_top10", title: "Top-10 voor het hoofdzoekwoord van elke site", ownerAgentId: "agt_sven", teamId: "tem_web",
      description: "Elke site staat in de top-10 voor zijn hoofdzoekwoord.",
      kpis: [
        { id: "kpi_top10", name: "Sites in top-10", unit: "sites", target: 10, current: 6, baseline: 3, measure: "gsc:position<=10 hoofdzoekwoord 28d", measuredAt: todayAt(7), source: gsc(120) },
        { id: "kpi_clicks", name: "Organische klikken", unit: "per maand", target: 12000, current: 8640, baseline: 5100, measure: "gsc:clicks 28d", measuredAt: todayAt(7), source: gsc(120) },
      ],
      milestones: [
        { title: "Technische fouten opgelost op alle sites", done: true },
        { title: "Interne links per cluster", due: ahead(14 * day), done: false },
      ],
      createdAt: at(60 * day), updatedAt: at(120),
    }),
    Goal.parse({
      id: "gol_leads", title: "50 leads per maand", ownerAgentId: "agt_daan", teamId: "tem_core",
      kpis: [
        { id: "kpi_leads", name: "Leads", unit: "per maand", target: 50, current: 31, baseline: 18, measure: "crm:leads 30d", measuredAt: todayAt(8), source: { kind: "api", title: "CRM", at: at(90) } },
        { id: "kpi_cpl", name: "Kosten per lead", unit: "€", target: 12, current: 15.4, baseline: 22, direction: "down", measure: "ads:cost/leads 30d", measuredAt: todayAt(8), source: { kind: "api", title: "Google Ads", at: at(90) } },
      ],
      createdAt: at(45 * day), updatedAt: at(90),
    }),
    Goal.parse({
      id: "gol_inbox", title: "Inbox elke werkdag leeg om 17:00", ownerAgentId: "agt_eva", teamId: "tem_core",
      kpis: [{ id: "kpi_inbox", name: "Werkdagen inbox leeg", unit: "dagen per week", target: 5, current: 4, baseline: 1, measure: "mail:inbox==0 at 17:00", measuredAt: at(day), source: { kind: "system", title: "Inbox-meting", at: at(day) } }],
      createdAt: at(20 * day), updatedAt: at(day),
    }),
  ];

  const readings: KpiReading[] = [];
  for (const g of goals) {
    for (const k of g.kpis) {
      const start = k.baseline ?? 0;
      const end = k.current ?? start;
      for (let w = 7; w >= 0; w--) {
        const f = (7 - w) / 7;
        const wobble = Math.sin(w * 1.7) * Math.abs(end - start) * 0.06;
        const value = Math.round((start + (end - start) * f + (w === 0 ? 0 : wobble)) * 10) / 10;
        readings.push(KpiReading.parse({ goalId: g.id, kpiId: k.id, value, at: at(w * 7 * day + 60), source: k.source ?? { kind: "system", at: at(w * 7 * day) } }));
      }
    }
  }

  const task = (t: Record<string, unknown>) => Task.parse({ createdBy: "agt_mila", createdAt: at(day), updatedAt: at(60), ...t });
  const tasks = [
    task({
      id: "tsk_rank", title: "Dagelijkse rankingcheck", goal: "Posities van de hoofdzoekwoorden controleren", type: "rank-check", ownerAgentId: "agt_sven", goalId: "gol_top10",
      status: "done", step: "report", createdBy: "agt_sven", createdAt: todayAt(7), updatedAt: todayAt(7, 4),
      result: { outcome: "nothing-needed", summary: "Posities stabiel (±1). Niets te doen.", evidence: [{ claim: "Gemiddelde positie 'warmtepomp kopen'", value: "7,2 → 7,4", source: gsc(400), trust: "official" }] },
      usage: { inputTokens: 4200, outputTokens: 310, costUsd: 0.02 },
    }),
    task({
      id: "tsk_audit", title: "SEO-audit warmtepomp-wijzer.nl", goal: "De tien belangrijkste problemen vinden, met bewijs en verwachte impact", type: "seo-audit",
      ownerAgentId: "agt_sven", goalId: "gol_top10", status: "running", step: "verify", priority: "high", createdBy: "user", createdAt: at(180), updatedAt: at(4),
      doneWhen: ["Top-10 problemen met bewijs", "Per probleem de verwachte impact"], requiredEvidence: ["Search Console 28 dagen", "Crawl van de hele site"],
      budget: { usdPerTask: 2 }, claims: ["site:warmtepomp-wijzer.nl"], usage: { inputTokens: 88_000, outputTokens: 6_400, costUsd: 0.96 },
    }),
    task({
      id: "tsk_rewrite", title: "Herschrijf /warmtepomp-kopen", goal: "Pagina beantwoordt de vijf meest gezochte vragen", type: "content-rewrite", ownerAgentId: "agt_noor",
      parentTaskId: "tsk_audit", goalId: "gol_top10", status: "waiting-approval", step: "verify", createdBy: "agt_sven", createdAt: at(150), updatedAt: at(25),
      claims: ["site:warmtepomp-wijzer.nl/page:/warmtepomp-kopen"], usage: { inputTokens: 21_000, outputTokens: 3_900, costUsd: 0.21 },
    }),
    task({
      id: "tsk_leads", title: "Leads van vorige week opvolgen", goal: "Elke lead binnen 2 werkdagen opgevolgd", ownerAgentId: "agt_daan", goalId: "gol_leads",
      status: "done", step: "report", createdAt: at(300), updatedAt: at(200),
      result: { outcome: "succeeded", summary: "7 leads opgevolgd; 2 offertes aangevraagd.", evidence: [{ claim: "Offerteaanvragen", value: "2", source: { kind: "api", title: "CRM", at: at(200) }, trust: "official" }] },
      usage: { inputTokens: 9_000, outputTokens: 1_200, costUsd: 0.05 },
    }),
    task({
      id: "tsk_mail", title: "Inbox opruimen", goal: "Inbox leeg; alleen wat jou nodig heeft blijft staan", ownerAgentId: "agt_eva", goalId: "gol_inbox",
      status: "done", step: "report", createdBy: "agt_eva", createdAt: todayAt(9), updatedAt: todayAt(9, 12),
      result: { outcome: "succeeded", summary: "38 mails verwerkt, 3 wachten op jou.", evidence: [] },
      usage: { inputTokens: 15_000, outputTokens: 900, costUsd: 0 },
    }),
    task({
      id: "tsk_compet", title: "Concurrentieanalyse laadpalen", goal: "Overzicht van de vijf grootste aanbieders met prijzen en sterke punten", ownerAgentId: "agt_rik",
      status: "waiting-user", step: "research", createdBy: "user", threadId: "thr_rik", createdAt: at(400), updatedAt: at(50), usage: { inputTokens: 30_000, outputTokens: 2_000, costUsd: 0.12 },
    }),
    task({
      id: "tsk_meta", title: "Meta-titels testen op zes pagina's", goal: "Hogere CTR op pagina's met veel vertoningen", type: "page-meta", ownerAgentId: "agt_sven",
      goalId: "gol_top10", status: "done", step: "report", createdAt: at(3 * day), updatedAt: at(2 * day),
      result: { outcome: "partially", summary: "4 van 6 pagina's aangepast; 2 zitten nog in de rusttijd.", evidence: [{ claim: "Rusttijd paginatitels", value: "28 dagen", source: { kind: "system", title: "Wijzigingslogboek", at: at(2 * day) }, trust: "own-result" }] },
      usage: { inputTokens: 12_000, outputTokens: 1_500, costUsd: 0.07 },
    }),
    task({
      id: "tsk_domain", title: "Domeinnaam kiezen voor nieuwe site", goal: "Een domein dat verkeer kan trekken", type: "domain-choice", ownerAgentId: "agt_mila",
      status: "done", step: "report", createdBy: "user", createdAt: at(2 * day), updatedAt: at(day + 300),
      result: { outcome: "needs-decision", summary: "Advies: niet warmtepompradar.nl (0 zoekvolume) maar warmtepomp-offerte.nl (1.900 per maand).", evidence: [] },
      usage: { inputTokens: 40_000, outputTokens: 3_000, costUsd: 0.31 },
    }),
  ];

  const run = (r: Record<string, unknown>) => Run.parse({ startedAt: at(60), ...r });
  const runs = [
    run({
      id: "run_audit", agentId: "agt_sven", taskId: "tsk_audit", model: "anthropic:claude-sonnet-5-5", status: "running", startedAt: at(42),
      skillsLoaded: [{ skillId: "seo-audit", version: "1.3.0", at: at(41) }, { skillId: "zoekwoordonderzoek", version: "2.0.1", at: at(35) }],
      usage: { inputTokens: 88_000, outputTokens: 6_400, cachedInputTokens: 51_000, costUsd: 0.96 },
    }),
    run({
      id: "run_rank", agentId: "agt_sven", taskId: "tsk_rank", model: "ollama:qwen3.8-27b", status: "succeeded", startedAt: todayAt(7), endedAt: todayAt(7, 4),
      skillsLoaded: [{ skillId: "zoekwoordonderzoek", version: "2.0.1", at: todayAt(7) }], usage: { inputTokens: 4200, outputTokens: 310, costUsd: 0 },
    }),
    run({
      id: "run_rewrite", agentId: "agt_noor", taskId: "tsk_rewrite", model: "openai:gpt-5.5-mini", status: "waiting-approval", startedAt: at(140),
      skillsLoaded: [{ skillId: "schrijfstijl-nl", version: "3.0.0", at: at(139) }, { skillId: "content-brief", version: "1.0.2", at: at(138) }],
      usage: { inputTokens: 21_000, outputTokens: 3_900, costUsd: 0.21 },
    }),
    run({
      id: "run_domain", agentId: "agt_mila", taskId: "tsk_domain", model: "anthropic:claude-sonnet-5-5", status: "succeeded", startedAt: at(2 * day), endedAt: at(day + 300),
      skillsLoaded: [{ skillId: "zoekwoordonderzoek", version: "2.0.1", at: at(2 * day) }], usage: { inputTokens: 40_000, outputTokens: 3_000, costUsd: 0.31 },
    }),
    run({
      id: "run_leads", agentId: "agt_daan", taskId: "tsk_leads", model: "anthropic:claude-haiku-5", status: "succeeded", startedAt: at(300), endedAt: at(200),
      skillsLoaded: [{ skillId: "lead-kwalificatie", version: "1.2.0", at: at(299) }], usage: { inputTokens: 9000, outputTokens: 1200, costUsd: 0.05 },
      report: { outcome: "succeeded", summary: "7 leads opgevolgd; 2 offertes aangevraagd.", by: "agent" },
    }),
    run({
      id: "run_compet", agentId: "agt_rik", taskId: "tsk_compet", threadId: "thr_rik", model: "openrouter:deepseek/deepseek-v4", status: "paused", startedAt: at(60), endedAt: at(50),
      usage: { inputTokens: 30_000, outputTokens: 2_000, costUsd: 0.12 },
      report: {
        outcome: "ask-user", summary: "Vijf Nederlandse aanbieders gevonden; drie Belgische aanbieders zijn ook groot in Zuid-Nederland.", by: "agent",
        question: { text: "Tellen alleen Nederlandse aanbieders mee, of ook Belgische?", options: ["Alleen Nederlandse", "Ook Belgische"] },
      },
    }),
    run({
      id: "run_week", agentId: "agt_mila", threadId: "thr_week", model: "anthropic:claude-sonnet-5-5", status: "succeeded", startedAt: at(94), endedAt: at(90),
      usage: { inputTokens: 6_100, outputTokens: 420, cachedInputTokens: 4_000, costUsd: 0.03 },
      output: "Deze week drie dingen die ertoe doen.",
    }),
  ];

  let seq = 0;
  const ev = (minutesAgo: number, e: Record<string, unknown>) => ({ id: `evt_seed${++seq}`, seq, at: at(minutesAgo), ...e }) as TeamBotEvent;
  const call = (runId: string, agentId: string, id: string, toolId: string, input: Record<string, unknown>, minutesAgo: number, extra: Record<string, unknown> = {}) =>
    ({ id, runId, agentId, toolId, input, at: at(minutesAgo), ...extra });
  const auditStart = { ...runs[0]!, status: "running", skillsLoaded: [] };
  const rankStart = { ...runs[1]!, status: "running" };
  delete (rankStart as { endedAt?: string }).endedAt;
  const runEvents: Record<string, TeamBotEvent[]> = {
    run_audit: [
      ev(42, { type: "run.started", agentId: "agt_sven", taskId: "tsk_audit", runId: "run_audit", data: auditStart }),
      ev(41, { type: "run.skill.loaded", agentId: "agt_sven", runId: "run_audit", data: { skillId: "seo-audit", version: "1.3.0" } }),
      ev(40, { type: "run.tool.call", agentId: "agt_sven", runId: "run_audit", data: call("run_audit", "agt_sven", "call_1", "gsc.query", { site: "warmtepomp-wijzer.nl", range: "28d", dimensions: ["page", "query"] }, 40) }),
      ev(39, { type: "run.tool.result", agentId: "agt_sven", runId: "run_audit", data: { callId: "call_1", ok: true, output: { rows: 1240, clicks: 2210, impressions: 98_400 }, durationMs: 1830, gate: "allowed", costUsd: 0 } }),
      ev(35, { type: "run.skill.loaded", agentId: "agt_sven", runId: "run_audit", data: { skillId: "zoekwoordonderzoek", version: "2.0.1" } }),
      ev(34, { type: "run.tool.call", agentId: "agt_sven", runId: "run_audit", data: call("run_audit", "agt_sven", "call_2", "dataforseo.keyword_volume", { keywords: ["warmtepomp kopen", "warmtepomp offerte", "hybride warmtepomp"], location: "NL" }, 34) }),
      ev(33, { type: "run.tool.result", agentId: "agt_sven", runId: "run_audit", data: { callId: "call_2", ok: true, output: { "warmtepomp kopen": 2400, "warmtepomp offerte": 1900, "hybride warmtepomp": 6600 }, durationMs: 2410, gate: "allowed", costUsd: 0.04 } }),
      ev(28, { type: "run.tool.call", agentId: "agt_sven", runId: "run_audit", data: call("run_audit", "agt_sven", "call_3", "crawler.crawl", { url: "https://warmtepomp-wijzer.nl", maxPages: 200 }, 28) }),
      ev(21, { type: "run.tool.result", agentId: "agt_sven", runId: "run_audit", data: { callId: "call_3", ok: true, output: { pages: 186, issues: 23, brokenLinks: 4 }, durationMs: 402_000, gate: "allowed", costUsd: 0 } }),
      ev(12, { type: "run.tool.call", agentId: "agt_sven", runId: "run_audit", data: call("run_audit", "agt_sven", "call_4", "wordpress.update_page", { page: "/warmtepomp-kopen" }, 12, { changeProposalId: "chg_kopen" }) }),
      ev(12, { type: "run.tool.result", agentId: "agt_sven", runId: "run_audit", data: { callId: "call_4", ok: false, gate: "pending-approval", error: "Wacht op akkoord", durationMs: 40, costUsd: 0 } }),
      ev(11, { type: "run.usage", agentId: "agt_sven", runId: "run_audit", data: { inputTokens: 88_000, outputTokens: 6_400, cachedInputTokens: 51_000, costUsd: 0.96 } }),
    ],
    run_rank: [
      ev(60 * 7, { type: "run.started", agentId: "agt_sven", taskId: "tsk_rank", runId: "run_rank", data: rankStart }),
      ev(60 * 7 - 1, { type: "run.skill.loaded", agentId: "agt_sven", runId: "run_rank", data: { skillId: "zoekwoordonderzoek", version: "2.0.1" } }),
      ev(60 * 7 - 1, { type: "run.tool.call", agentId: "agt_sven", runId: "run_rank", data: call("run_rank", "agt_sven", "call_r1", "gsc.query", { range: "7d", dimensions: ["query"] }, 419) }),
      ev(60 * 7 - 2, { type: "run.tool.result", agentId: "agt_sven", runId: "run_rank", data: { callId: "call_r1", ok: true, output: { changedMoreThan3: 0 }, durationMs: 1200, gate: "allowed", costUsd: 0 } }),
      ev(60 * 7 - 4, { type: "run.finished", agentId: "agt_sven", taskId: "tsk_rank", runId: "run_rank", data: runs[1]! }),
    ],
  };

  const approvals = [
    Approval.parse({
      id: "apr_publish", agentId: "agt_noor", runId: "run_rewrite", taskId: "tsk_rewrite", kind: "tool-call", title: "Herschreven pagina /warmtepomp-kopen publiceren",
      explanation: "De nieuwe tekst beantwoordt de vijf meest gezochte vragen. Verwacht: CTR van 2,1% naar ongeveer 3% binnen 28 dagen. De vorige versie blijft bewaard, terugdraaien kan altijd.",
      payload: { resource: "site:warmtepomp-wijzer.nl/page:/warmtepomp-kopen", changeId: "chg_kopen" }, createdAt: at(25),
    }),
    Approval.parse({
      id: "apr_domain", agentId: "agt_mila", taskId: "tsk_domain", kind: "decision", title: "Domein warmtepomp-offerte.nl registreren",
      explanation: "Advies op basis van zoekvolume (1.900 per maand) in plaats van warmtepompradar.nl (0 per maand). Kost € 9,99 per jaar.",
      payload: { decisionId: "dec_domain" }, createdAt: at(day + 290),
    }),
    Approval.parse({
      id: "apr_spend", agentId: "agt_sven", kind: "spend", title: "DataForSEO-tegoed opwaarderen ($20)",
      explanation: "Het tegoed is bijna op (nog $1,40). Nodig voor zoekvolumes van 40 nieuwe zoekwoorden. Gratis alternatief: Google Trends, maar dan zonder absolute aantallen.",
      payload: { amountUsd: 20 }, createdAt: at(70),
    }),
    Approval.parse({
      id: "apr_old", agentId: "agt_eva", kind: "tool-call", title: "Afspraak verzetten naar donderdag", explanation: "Klant vroeg om een later tijdstip.",
      status: "approved", scope: "once", decidedVia: "phone", createdAt: at(day), decidedAt: at(day - 10),
    }),
  ];

  const evidence = (claim: string, value: string, title: string, minutesAgo: number, trust = "official") => ({ claim, value, source: { kind: "api", title, at: at(minutesAgo) }, trust });
  const proposals = [
    Proposal.parse({
      id: "prp_domain", taskId: "tsk_domain", agentId: "agt_mila", kind: "strategy", question: "Welk domein kiezen we voor de nieuwe warmtepomp-site?",
      userIdea: "warmtepompradar.nl",
      recommendation: "Kies warmtepomp-offerte.nl: 1.900 zoekopdrachten per maand met koopintentie. warmtepompradar.nl heeft geen zoekvolume.",
      options: [
        { title: "warmtepomp-offerte.nl", description: "Exacte match op een zoekwoord met koopintentie.", pros: ["1.900 zoekopdrachten per maand", "Mensen die een offerte zoeken"], cons: ["Concurreert met grote offertesites"], evidence: [evidence("Zoekvolume 'warmtepomp offerte'", "1.900 per maand", "DataForSEO", 2 * day)] },
        { title: "warmtepompradar.nl", description: "Merknaam zonder zoekwoord.", pros: ["Kort en herkenbaar"], cons: ["Niemand zoekt hierop", "Geen koopintentie"], evidence: [evidence("Zoekvolume 'warmtepompradar'", "0 per maand", "DataForSEO", 2 * day)], isUserIdea: true },
        { title: "Offertemodule op warmtepomp-wijzer.nl", description: "Geen nieuw domein; bestaande autoriteit gebruiken.", pros: ["Rankt sneller", "Geen extra site om te onderhouden"], cons: ["Minder ruimte voor een eigen merk"], evidence: [evidence("Domeinautoriteit bestaande site", "34", "Ahrefs", 2 * day, "community")] },
      ],
      recommendedOptionIndex: 0,
      doNothing: { assessment: "Niets doen kost niets, maar laat ongeveer 1.900 zoekopdrachten per maand liggen.", isBest: false },
      evidence: [evidence("Moeilijkheid 'warmtepomp offerte'", "41/100", "DataForSEO", 2 * day)],
      assumptions: ["Zoekvolume blijft in 2027 ongeveer gelijk"], confidence: 0.78, dataGaps: ["Geen klikprijs (CPC) beschikbaar voor 'warmtepomp offerte'"],
      createdAt: at(day + 320),
    }),
    Proposal.parse({
      id: "prp_ads", agentId: "agt_daan", kind: "money", question: "Google Ads-budget verdubbelen naar € 30 per dag?", userIdea: "Ja, verdubbelen voor meer leads",
      recommendation: "Niet verhogen. De kosten per lead stijgen al drie weken; eerst de landingspagina verbeteren en dan opnieuw meten.",
      options: [
        { title: "Budget gelijk houden en landingspagina testen", description: "A/B-test met een kortere offerteknop.", pros: ["Geen extra kosten", "Pakt de oorzaak aan"], cons: ["Resultaat pas na drie weken zichtbaar"] },
        { title: "Budget verdubbelen", description: "Jouw voorstel.", pros: ["Meer klikken"], cons: ["Kosten per lead lopen verder op"], evidence: [evidence("Kosten per lead, 3 weken", "€ 13,10 → € 15,40", "Google Ads", 3 * day)], isUserIdea: true },
      ],
      doNothing: { assessment: "Budget gelijk houden is hier de beste keuze: extra budget gaat naar duurdere klikken.", isBest: true },
      confidence: 0.71, createdAt: at(4 * day),
    }),
    Proposal.parse({
      id: "prp_tool", agentId: "agt_sven", kind: "money", question: "Betaalde crawler-licentie aanschaffen (€ 259 per jaar)?",
      recommendation: "Niet nodig: de gratis crawler haalt alle 14 sites binnen de limiet.",
      options: [{ title: "Gratis crawler blijven gebruiken", description: "Limiet van 500 pagina's per site is ruim genoeg.", pros: ["Gratis"], cons: ["Geen JavaScript-rendering"] }],
      doNothing: { assessment: "Niets doen is het beste.", isBest: true }, confidence: 0.86, createdAt: at(9 * day),
    }),
  ];
  const critiques = [
    Critique.parse({
      proposalId: "prp_domain", criticModel: "openai:gpt-5.5",
      strongestCounterArgument: "Een nieuw domein heeft geen autoriteit; tegen grote offertesites rankt het mogelijk pas na 6 tot 12 maanden.",
      flawedPremises: ["Zoekvolume is niet hetzelfde als verkeer: een nieuwe site haalt dat volume niet direct."], missingData: ["Moeilijkheidsgraad van de top-10"],
      necessity: "questionable", verdict: "agree", notes: "Eens dat warmtepompradar.nl afvalt. Overweeg eerst optie 3 (module op de bestaande site).", createdAt: at(day + 310),
    }),
    Critique.parse({
      proposalId: "prp_ads", criticModel: "google:gemini-3-pro", strongestCounterArgument: "Seizoensdrukte kan tijdelijk zijn; in januari stijgt de vraag naar warmtepompen.",
      necessity: "not-needed", verdict: "agree", notes: "Eens: eerst de conversie op de landingspagina oplossen.", createdAt: at(4 * day - 10),
    }),
    Critique.parse({
      proposalId: "prp_tool", criticModel: "openai:gpt-5.5", strongestCounterArgument: "Zonder JavaScript-rendering mis je mogelijk problemen op twee sites met een React-thema.",
      missingData: ["Welke sites JavaScript-rendering nodig hebben"], necessity: "not-needed", verdict: "needs-data", createdAt: at(9 * day - 5),
    }),
  ];
  const decisions = [
    Decision.parse({ id: "dec_domain", proposalId: "prp_domain", final: "warmtepomp-offerte.nl registreren; eerst drie maanden testen als module op de bestaande site.", contradictsUser: true, dissent: "Criticus: begin met de module op de bestaande site.", needsUserApproval: true, approvalId: "apr_domain", status: "proposed", createdAt: at(day + 300) }),
    Decision.parse({ id: "dec_ads", proposalId: "prp_ads", final: "Budget gelijk houden; landingspagina-test gestart.", contradictsUser: true, needsUserApproval: false, status: "approved", decidedBy: "council", createdAt: at(4 * day - 20) }),
    Decision.parse({ id: "dec_tool", proposalId: "prp_tool", final: "Geen licentie; de gratis crawler blijft.", contradictsUser: false, warnings: ["De criticus vroeg om meer data: welke sites hebben JavaScript-rendering nodig?"], needsUserApproval: false, status: "executed", decidedBy: "council", createdAt: at(9 * day - 10) }),
  ];

  const changes = [
    ChangeRecord.parse({
      id: "chg_home", agentId: "agt_sven", resource: "site:warmtepomp-wijzer.nl/page:/", kind: "page-meta", status: "measuring",
      problem: "CTR van de homepage (2,1%) ligt onder het gemiddelde voor positie 4.", evidence: [evidence("CTR homepage 28 dagen", "2,1%", "Google Search Console", 10 * day)],
      expectedEffect: "CTR +0,5 procentpunt", metric: "gsc:ctr page=/ 28d", measureAfterDays: 28, rollbackPlan: "Vorige titel en beschrijving terugzetten",
      baseline: 2.1, appliedAt: at(10 * day), measureAt: ahead(18 * day), cooldownUntil: ahead(18 * day), createdAt: at(10 * day),
    }),
    ChangeRecord.parse({
      id: "chg_title", agentId: "agt_sven", resource: "site:zonnepaneel-gids.nl/page:/kosten", kind: "page-meta", status: "kept",
      problem: "Titel noemde de merknaam vooraan en de zoekvraag pas achteraan.", evidence: [evidence("CTR /kosten", "2,6%", "Google Search Console", 50 * day)],
      expectedEffect: "Hogere CTR", metric: "gsc:ctr page=/kosten 28d", measureAfterDays: 28, rollbackPlan: "Oude titel terugzetten",
      baseline: 2.6, result: 3.4, verdict: "improved", appliedAt: at(45 * day), measuredAt: at(17 * day), necessity: "needed", lesson: "Een vraag vooraan in de titel werkt beter dan de merknaam.", createdAt: at(46 * day),
    }),
    ChangeRecord.parse({
      id: "chg_faq", agentId: "agt_noor", resource: "site:laadpaal-advies.nl/page:/thuislader", kind: "page-content", status: "reverted",
      problem: "Veelgestelde vragen stonden onderaan.", evidence: [evidence("Scrolldiepte", "38%", "Analytics", 60 * day)], expectedEffect: "Meer leads",
      metric: "leads page=/thuislader 28d", measureAfterDays: 28, rollbackPlan: "Vorige versie terugzetten", baseline: 9, result: 6, verdict: "worse",
      appliedAt: at(58 * day), measuredAt: at(30 * day), rollbackTaskId: "tsk_faq_back", lesson: "Een FAQ-blok boven de offerteknop kost leads.", createdAt: at(59 * day),
    }),
    ChangeRecord.parse({
      id: "chg_kopen", agentId: "agt_noor", taskId: "tsk_rewrite", resource: "site:warmtepomp-wijzer.nl/page:/warmtepomp-kopen", kind: "page-content", status: "proposed",
      problem: "Pagina beantwoordt de vijf meest gezochte vragen niet.", evidence: [evidence("Vertoningen zonder klik", "14.200 in 28 dagen", "Google Search Console", 40)],
      expectedEffect: "CTR van 2,1% naar ongeveer 3%", metric: "gsc:ctr page=/warmtepomp-kopen 28d", measureAfterDays: 28, rollbackPlan: "Vorige versie terugzetten (bewaard)", createdAt: at(26),
    }),
    ChangeRecord.parse({
      id: "chg_reject", agentId: "agt_sven", resource: "site:warmtepomp-wijzer.nl/page:/", kind: "page-meta", status: "rejected",
      problem: "De titel kan nog korter.", evidence: [evidence("Titellengte", "62 tekens", "Crawler", 3 * day, "own-result")], expectedEffect: "Iets hogere CTR",
      metric: "gsc:ctr page=/ 28d", measureAfterDays: 28, rollbackPlan: "Terugzetten", rejectionReason: "Rusttijd: deze titel is 10 dagen geleden aangepast en wordt nog gemeten.", rejectionCode: "cooldown", createdAt: at(3 * day),
    }),
    ChangeRecord.parse({
      id: "chg_alt", agentId: "agt_noor", resource: "site:zonnepaneel-gids.nl/page:/kosten", kind: "page-content", status: "rejected",
      problem: "Alt-teksten kunnen beschrijvender.", evidence: [], expectedEffect: "Iets meer verkeer uit afbeeldingen",
      metric: "gsc:clicks searchType=image 28d", measureAfterDays: 28, rollbackPlan: "Terugzetten", necessity: "not-needed", rejectionCode: "not-needed",
      rejectionReason: "Afbeeldingen leveren 0,3% van het verkeer; geen probleem dat een wijziging rechtvaardigt.", createdAt: at(5 * day),
    }),
  ];

  const mem = (m: Record<string, unknown>) => MemoryItem.parse({ createdAt: at(10 * day), updatedAt: at(5 * day), ...m });
  const memory = [
    mem({ id: "mem_profile", kind: "profile", scope: { level: "global" }, title: "Werkwijze", content: "Wil korte antwoorden met cijfers. Geen meepraten: zeg het als een idee slechter is.", source: { kind: "user", title: "Chat met Mila", at: at(20 * day) }, confidence: 0.95, pinned: true }),
    mem({ id: "mem_sites", kind: "core", scope: { level: "team", teamId: "tem_web" }, title: "Websites", content: "14 sites in beheer. Hoofddoel: leads voor warmtepompen, zonnepanelen en laadpalen.", source: { kind: "user", title: "Onboarding", at: at(30 * day) }, confidence: 0.9 }),
    mem({ id: "mem_vol", kind: "fact", scope: { level: "private", agentId: "agt_sven" }, content: "Zoekvolume 'warmtepomp kopen': 2.400 per maand.", source: { kind: "api", title: "DataForSEO", at: at(6 * day) }, confidence: 0.9, validFrom: at(6 * day), entityIds: ["kw:warmtepomp kopen"], tags: ["zoekvolume"], createdAt: at(6 * day), updatedAt: at(6 * day) }),
    mem({ id: "mem_vol_old", kind: "fact", scope: { level: "private", agentId: "agt_sven" }, content: "Zoekvolume 'warmtepomp kopen': 1.900 per maand.", source: { kind: "api", title: "DataForSEO", at: at(120 * day) }, confidence: 0.9, validFrom: at(120 * day), validUntil: at(6 * day), supersededBy: "mem_vol", tags: ["zoekvolume"], createdAt: at(120 * day), updatedAt: at(6 * day) }),
    mem({ id: "mem_lesson_domain", kind: "lesson", scope: { level: "global" }, content: "Kies domeinen op zoekvolume, niet op merkgevoel.", source: { kind: "user", title: "Correctie in chat", at: at(day) }, confidence: 0.95, pinned: true, createdAt: at(day), updatedAt: at(day) }),
    mem({ id: "mem_lesson_faq", kind: "lesson", scope: { level: "team", teamId: "tem_web" }, content: "Een FAQ-blok niet boven de offerteknop plaatsen: dat kostte een derde van de leads.", source: { kind: "system", title: "Wijziging chg_faq teruggedraaid", ref: "chg_faq", at: at(30 * day) }, confidence: 0.85 }),
    mem({ id: "mem_episode_meta", kind: "episode", scope: { level: "team", teamId: "tem_web" }, content: "Meta-titels herschreven op 6 sites: CTR +0,8 procentpunt na 14 dagen.", source: { kind: "agent", title: "Run van Sven", ref: "run_meta", at: at(2 * day) }, confidence: 0.8 }),
    mem({ id: "mem_entity_site", kind: "entity", scope: { level: "global" }, title: "warmtepomp-wijzer.nl", content: "WordPress op eigen VPS. Hoofdzoekwoord 'warmtepomp kopen'. 186 pagina's.", source: { kind: "tool", title: "Crawler", at: at(21) }, confidence: 0.85, entityIds: ["site:warmtepomp-wijzer.nl"], updatedAt: at(21) }),
    mem({ id: "mem_knowledge_update", kind: "knowledge", scope: { level: "global" }, content: "Google core update november 2026: meer gewicht voor bronnen met eigen ervaring (fora, reviews).", source: { kind: "web", title: "Google Search Central", url: "https://developers.google.com/search/updates", at: at(9 * day) }, confidence: 0.7 }),
  ];
  const oldVol = { ...memory[3]! };
  delete (oldVol as { validUntil?: string }).validUntil;
  delete (oldVol as { supersededBy?: string }).supersededBy;
  const journal = [
    MemoryJournalEntry.parse({ id: "jrn_1", op: "supersede", itemId: "mem_vol_old", before: oldVol, after: memory[3], actor: "agt_sven", at: at(6 * day) }),
    MemoryJournalEntry.parse({ id: "jrn_2", op: "create", itemId: "mem_vol", after: memory[2], actor: "agt_sven", at: at(6 * day) }),
    MemoryJournalEntry.parse({ id: "jrn_3", op: "create", itemId: "mem_lesson_domain", after: memory[4], actor: "user", at: at(day) }),
    MemoryJournalEntry.parse({ id: "jrn_4", op: "update", itemId: "mem_entity_site", before: { ...memory[7]!, content: "WordPress op eigen VPS. Hoofdzoekwoord 'warmtepomp kopen'." }, after: memory[7], actor: "agt_sven", at: at(21) }),
    MemoryJournalEntry.parse({ id: "jrn_5", op: "update", itemId: "mem_sites", before: { ...memory[1]!, confidence: 0.75 }, after: memory[1], actor: "system:memory", at: at(8 * 60), batchId: "bat_night" }),
    MemoryJournalEntry.parse({ id: "jrn_6", op: "promote", itemId: "mem_lesson_faq", before: { ...memory[5]!, scope: { level: "private", agentId: "agt_noor" } }, after: memory[5], actor: "system:memory", at: at(8 * 60 - 1), batchId: "bat_night" }),
  ].reverse();

  const skill = (s: Record<string, unknown>) => SkillMeta.parse({ path: `skills/${String(s.id)}/SKILL.md`, updatedAt: at(10 * day), ...s });
  const skills = [
    skill({ id: "seo-audit", name: "SEO-audit", description: "Technische en inhoudelijke audit van een site, met bewijs per probleem.", version: "1.3.0", source: { kind: "github", url: "https://github.com/example/seo-skills", pin: "a1b2c3d" }, trust: "community", requiredForTaskTypes: ["seo-audit"], requiresTools: ["gsc.query", "crawler.crawl"] }),
    skill({ id: "zoekwoordonderzoek", name: "Zoekwoordonderzoek", description: "Zoekvolume, moeilijkheid en intentie ophalen, met gratis terugval.", version: "2.0.1", source: { kind: "builtin" }, trust: "official", requiredForTaskTypes: ["domain-choice", "rank-check"] }),
    skill({ id: "meta-titels", name: "Meta-titels", description: "Titels en beschrijvingen herschrijven op basis van zoekvragen.", version: "1.2.0-shadow", source: { kind: "agent-created" }, trust: "own-result", status: "shadow", requiredForTaskTypes: ["page-meta"], updatedAt: at(3 * day) }),
    skill({ id: "schrijfstijl-nl", name: "Schrijfstijl NL", description: "Huisstijl: kort, actief, je-vorm, geen jargon.", version: "3.0.0", source: { kind: "user" }, trust: "own-result", pinned: true }),
    skill({ id: "content-brief", name: "Contentbrief", description: "Brief met zoekvragen, structuur en bronnen voor een pagina.", version: "1.0.2", source: { kind: "skills.sh", url: "https://skills.sh/content-brief" }, trust: "community" }),
    skill({ id: "inbox-triage", name: "Inbox-triage", description: "Mail sorteren: zelf afhandelen, doorzetten of aan jou voorleggen.", version: "1.4.0", source: { kind: "builtin" }, trust: "official" }),
    skill({ id: "lead-kwalificatie", name: "Leadkwalificatie", description: "Leads scoren op budget, regio en urgentie.", version: "1.2.0", source: { kind: "builtin" }, trust: "official" }),
    skill({ id: "concurrentie-analyse", name: "Concurrentieanalyse", description: "Aanbieders vergelijken op prijs, aanbod en reviews.", version: "0.9.0", source: { kind: "clawhub", url: "https://clawhub.ai/skills/competitor-analysis" }, trust: "unverified", status: "quarantine", updatedAt: at(2 * day) }),
  ];
  const stats = [
    SkillStats.parse({ skillId: "seo-audit", version: "1.3.0", loads: 42, runsSucceeded: 37, runsFailed: 3, feedback: { worked: 18, "did-not-work": 2 }, lastUsedAt: at(41) }),
    SkillStats.parse({ skillId: "zoekwoordonderzoek", version: "2.0.1", loads: 65, runsSucceeded: 61, runsFailed: 1, feedback: { worked: 30 }, lastUsedAt: at(35) }),
    SkillStats.parse({ skillId: "meta-titels", version: "1.2.0-shadow", loads: 6, runsSucceeded: 5, runsFailed: 0, feedback: { worked: 3 }, lastUsedAt: at(2 * day) }),
    SkillStats.parse({ skillId: "schrijfstijl-nl", version: "3.0.0", loads: 28, runsSucceeded: 26, runsFailed: 1, feedback: { worked: 12, bad: 1 }, lastUsedAt: at(139) }),
    SkillStats.parse({ skillId: "content-brief", version: "1.0.2", loads: 14, runsSucceeded: 12, runsFailed: 2, feedback: { worked: 5 }, lastUsedAt: at(138) }),
    SkillStats.parse({ skillId: "inbox-triage", version: "1.4.0", loads: 120, runsSucceeded: 118, runsFailed: 0, feedback: {}, lastUsedAt: todayAt(9) }),
    SkillStats.parse({ skillId: "lead-kwalificatie", version: "1.2.0", loads: 33, runsSucceeded: 24, runsFailed: 6, feedback: { outdated: 3, worked: 4 }, lastUsedAt: at(299) }),
  ];

  const knowledge = [
    KnowledgeItem.parse({ id: "kn_core", url: "https://developers.google.com/search/updates/core-updates", title: "Core update november 2026", summary: "Meer gewicht voor bronnen met eigen ervaring; dunne vergelijkingspagina's dalen.", sourceKind: "google-updates", trust: "official", confirmations: [{ url: "https://www.searchenginejournal.com/", at: at(8 * day) }, { url: "https://www.reddit.com/r/SEO/", at: at(7 * day) }], relevance: { agt_sven: 0.92, agt_noor: 0.7 }, publishedAt: at(9 * day), fetchedAt: at(6 * day), contentHash: "h1" }),
    KnowledgeItem.parse({ id: "kn_links", url: "https://www.reddit.com/r/SEO/", title: "Interne links vanuit blogs: +12% klikken", summary: "Ervaring van een sitebeheerder: interne links vanuit populaire blogposts naar productpagina's gaven +12% klikken in zes weken.", sourceKind: "reddit", trust: "community", confirmations: [{ url: "https://news.ycombinator.com/", at: at(3 * day) }], relevance: { agt_sven: 0.81 }, fetchedAt: at(3 * day), contentHash: "h2" }),
    KnowledgeItem.parse({ id: "kn_skills", url: "https://github.com/agentskills/agentskills", title: "Agent Skills-specificatie 1.2", summary: "Nieuw veld voor verplichte tools; skills zonder die tools worden verborgen.", sourceKind: "github", trust: "official", relevance: { agt_mila: 0.6 }, fetchedAt: at(2 * day), contentHash: "h3" }),
    KnowledgeItem.parse({ id: "kn_hn", url: "https://news.ycombinator.com/", title: "Warmtepompsubsidie 2027 mogelijk lager", summary: "Gerucht op een forum; nog geen officiële bron.", sourceKind: "hackernews", trust: "unverified", relevance: { agt_rik: 0.66 }, fetchedAt: at(day), contentHash: "h4" }),
  ];
  const watchers = [
    Watcher.parse({ id: "wch_google", kind: "google-updates", target: "Google Search Central", agentIds: ["agt_sven", "agt_rik"], cron: "0 6 * * *", lastRunAt: todayAt(6) }),
    Watcher.parse({ id: "wch_reddit", kind: "reddit", target: "r/SEO", query: "interne links OR core update", agentIds: ["agt_sven"], lastRunAt: at(180) }),
    Watcher.parse({ id: "wch_github", kind: "github", target: "agentskills/agentskills", agentIds: ["agt_mila"], cron: "0 */12 * * *", lastRunAt: at(400) }),
  ];
  const learning = [
    LearningProposal.parse({ id: "lrn_title", runId: "run_meta", agentId: "agt_sven", kind: "lesson", title: "Vraag vooraan in de meta-titel", diff: "+ Zet de zoekvraag vooraan in de titel; merknaam achteraan.", rationale: "CTR 2,6% → 3,4% op /kosten (wijziging chg_title).", testResult: "passed", status: "active", createdAt: at(2 * day) }),
    LearningProposal.parse({ id: "lrn_cwv", runId: "run_audit", agentId: "agt_sven", kind: "skill-patch", title: "seo-audit: Core Web Vitals per sjabloon", diff: "## Stap 4\n+ Meet Core Web Vitals per paginasjabloon, niet per pagina.", rationale: "Drie problemen kwamen uit één sjabloon; per pagina meten kostte 40 minuten extra.", testResult: "passed", status: "shadow", createdAt: at(3 * day) }),
    LearningProposal.parse({ id: "lrn_region", runId: "run_leads", agentId: "agt_daan", kind: "memory", title: "Leads uit Zeeland converteren twee keer zo vaak", diff: "+ Feit: conversie Zeeland 18% tegen 9% gemiddeld (laatste 90 dagen).", rationale: "Uit zeven weken CRM-data; helpt bij prioriteren.", status: "proposed", createdAt: at(200) }),
    LearningProposal.parse({ id: "lrn_skill", runId: "run_leads", agentId: "agt_daan", kind: "new-skill", title: "Nieuwe skill: offertes opvolgen per e-mail", diff: "---\nname: offerte-opvolging\ndescription: Offertes na 3 en 7 dagen opvolgen\n---", rationale: "Twee keer handmatig hetzelfde stappenplan gevolgd.", status: "proposed", createdAt: at(190) }),
  ];

  const routine = (r: Record<string, unknown>) => Routine.parse({ createdAt: at(30 * day), ...r });
  const routines = [
    routine({ id: "rtn_rank", name: "Dagelijkse rankingcheck", agentId: "agt_sven", trigger: { kind: "cron", expr: "0 7 * * *" }, instruction: "Controleer de posities van de hoofdzoekwoorden. Alleen melden als iets meer dan drie plaatsen verschuift.", taskType: "rank-check", budget: { usdPerTask: 0.1 }, lastRunAt: todayAt(7) }),
    routine({ id: "rtn_inbox", name: "Inbox opruimen", agentId: "agt_eva", trigger: { kind: "cron", expr: "0 9,13,16 * * 1-5" }, instruction: "Verwerk nieuwe mail. Leg alleen voor wat een beslissing van jou nodig heeft.", lastRunAt: todayAt(9) }),
    routine({ id: "rtn_week", name: "Weekrapport doelen", agentId: "agt_mila", trigger: { kind: "cron", expr: "0 8 * * 1" }, instruction: "Rapporteer per doel de voortgang met cijfers en wat er nodig is.", quietWhenNothing: false, wakePc: true }),
    routine({ id: "rtn_leads", name: "Leads opvolgen", agentId: "agt_daan", trigger: { kind: "cron", expr: "30 10 * * 1-5" }, instruction: "Volg nieuwe leads binnen twee werkdagen op." }),
    routine({ id: "rtn_watch", name: "Google-updates volgen", agentId: "agt_rik", trigger: { kind: "interval", everyMinutes: 360 }, instruction: "Kijk of er nieuwe Google-updates zijn die onze sites raken.", lastRunAt: at(150) }),
    routine({ id: "rtn_measure", name: "Meting homepage-titel", agentId: "agt_sven", trigger: { kind: "once", at: ahead(18 * day) }, instruction: "Meet de CTR van de homepage en beslis: houden of terugdraaien (chg_home).", catchUp: "run-once" }),
  ];

  const login = (l: Record<string, unknown>) => Login.parse({ createdAt: at(30 * day), lastCheckedAt: at(30), ...l });
  const logins = [
    login({ id: "lgn_gsc", label: "Google Search Console", service: "google-search-console", kind: "oauth", allowedAgentIds: ["agt_sven", "agt_noor"], status: "ok" }),
    login({ id: "lgn_wp", label: "WordPress warmtepomp-wijzer.nl", service: "wordpress", kind: "browser-session", sites: ["warmtepomp-wijzer.nl"], allowedAgentIds: ["agt_sven", "agt_noor"], concurrency: "exclusive", status: "ok" }),
    login({ id: "lgn_dfs", label: "DataForSEO", service: "dataforseo", kind: "api-key", allowedAgentIds: ["agt_sven", "agt_rik"], status: "ok" }),
    login({ id: "lgn_mail", label: "Zakelijke mail", service: "microsoft-365", kind: "oauth", allowedAgentIds: ["agt_eva"], status: "expired", lastCheckedAt: at(90) }),
    Login.parse({ id: "lgn_ads", label: "Google Ads", service: "google-ads", kind: "oauth", allowedAgentIds: ["agt_daan"], status: "needs-login", createdAt: at(3 * day) }),
    login({ id: "lgn_telegram", label: "Telegram-bot", service: "telegram", kind: "api-key", status: "ok" }),
  ];

  const providers = [
    ProviderStatus.parse({ id: "anthropic", kind: "api", label: "Anthropic", available: true }),
    ProviderStatus.parse({ id: "openai", kind: "api", label: "OpenAI", available: true }),
    ProviderStatus.parse({ id: "google", kind: "api", label: "Google", available: false, state: "no-key" }),
    ProviderStatus.parse({ id: "cli:claude-code", kind: "cli", label: "Claude Code (abonnement)", available: true, usageWindows: [{ name: "5 uur", usedFraction: 0.34, resetsAt: ahead(140) }, { name: "Week", usedFraction: 0.61, resetsAt: ahead(3 * day) }] }),
    ProviderStatus.parse({ id: "ollama", kind: "local", label: "Ollama (lokaal)", available: true, detail: "qwen3.8-27b geladen op de GPU" }),
    ProviderStatus.parse({ id: "openrouter", kind: "api", label: "OpenRouter", available: false, state: "benched", detail: "429 rate limit", benchedUntil: ahead(25) }),
    ProviderStatus.parse({ id: "lan-llama", kind: "api", label: "llama.cpp op de NAS", available: true }),
  ];
  const settings = Settings.parse({
    locale: "nl", theme: "system",
    providers: {
      anthropic: { enabled: true, hasKey: true }, openai: { enabled: true, hasKey: true }, google: { enabled: false, hasKey: false },
      ollama: { enabled: true, baseUrl: "http://127.0.0.1:11434", hasKey: false },
      openrouter: { enabled: true, hasKey: true },
      "lan-llama": { enabled: true, baseUrl: "http://192.168.1.20:8080/v1", label: "llama.cpp op de NAS", compatible: "openai", needsKey: false, hasKey: false },
    },
    routing: {
      plan: { primary: "anthropic:claude-sonnet-5-5", fallback: ["openai:gpt-5.5"] },
      act: { primary: "anthropic:claude-sonnet-5-5", fallback: ["openrouter:deepseek/deepseek-v4"] },
      critic: { primary: "openai:gpt-5.5", fallback: ["google:gemini-3-pro"] },
      cheap: { primary: "ollama:qwen3.8-27b", fallback: ["anthropic:claude-haiku-5"] },
      embedding: { primary: "transformers:Xenova/multilingual-e5-small", fallback: [] },
    },
    notifications: { phone: true, quietHours: "22:00-07:30" },
    channels: { telegram: { enabled: true, loginId: "lgn_telegram", takesNotifications: true } },
    security: { denyTools: ["shell", "mcp:wordpress:delete_*"] },
    pcAccessHotkey: "Ctrl+Alt+Pause",
  });
  const devices = [
    DeviceView.parse({ id: "dev_phone", name: "iPhone", platform: "ios", pairedAt: at(12 * day), lastSeenAt: at(14), hasPush: true }),
    DeviceView.parse({ id: "dev_laptop", name: "Laptop (browser)", platform: "web", pairedAt: at(40 * day), lastSeenAt: at(5 * day), hasPush: false }),
  ];
  const senders = [
    ChannelSender.parse({ channel: "telegram", senderId: "551203", displayName: "Jij (Telegram)", role: "owner", pairedAt: at(10 * day), threadId: "thr_week" }),
    ChannelSender.parse({ channel: "telegram", senderId: "771940", displayName: "Collega Anne", role: "member", pairedAt: at(4 * day) }),
  ];
  const secretKeys: Record<string, string[]> = { lgn_telegram: ["token"], lgn_dfs: ["apiKey"] };
  const audit: AuditDraft[] = [
    { at: at(25), actor: "agent:agt_noor", action: "approval.requested", subject: "apr_publish", data: {} },
    { at: at(21), actor: "agent:agt_sven", action: "tool.call", subject: "crawler.crawl", data: { pages: 186 } },
    { at: at(12), actor: "system:security", action: "tool.pending-approval", subject: "wordpress.update_page", data: {} },
  ];

  const threads = [
    Thread.parse({ id: "thr_week", agentId: "agt_mila", title: "Planning deze week", createdAt: at(day), updatedAt: at(90) }),
    Thread.parse({ id: "thr_rik", agentId: "agt_rik", title: "Concurrentieanalyse laadpalen", createdAt: at(400), updatedAt: at(50) }),
  ];
  const messages = [
    Message.parse({ id: "msg_w1", threadId: "thr_week", role: "user", text: "Wat staat er deze week op de planning?", at: at(95) }),
    Message.parse({
      id: "msg_w2", threadId: "thr_week", role: "agent", agentId: "agt_mila", runId: "run_week", at: at(90),
      text: "Deze week drie dingen die ertoe doen:\n\n1. **SEO-audit warmtepomp-wijzer.nl** (Sven) — loopt, vandaag klaar.\n2. **Herschreven pagina /warmtepomp-kopen** — wacht op jouw akkoord.\n3. **Leads opvolgen** — 7 van 7 gedaan.\n\n| Doel | Nu | Streef |\n|---|---:|---:|\n| Sites in top-10 | 6 | 10 |\n| Leads per maand | 31 | 50 |\n| Inbox leeg | 4 dagen | 5 dagen |\n\nVerder is er niets nodig: de andere sites staan stabiel.",
    }),
    Message.parse({
      id: "msg_q1", threadId: "thr_rik", role: "agent", agentId: "agt_rik", at: at(50),
      text: "Tellen alleen Nederlandse aanbieders mee, of ook Belgische?\n- Alleen Nederlandse\n- Ook Belgische",
      cards: [{ type: "task-question", data: { taskId: "tsk_compet", options: ["Alleen Nederlandse", "Ook Belgische"] } }],
    }),
  ];

  const templates = [
    { slug: "seo", name: "SEO-specialist", description: "Posities, verkeer en technische gezondheid van websites." },
    { slug: "content", name: "Contentschrijver", description: "Schrijft pagina's op basis van zoekvragen en data." },
    { slug: "leads", name: "Leads & offertes", description: "Kwalificeert leads en volgt offertes op." },
    { slug: "agenda", name: "Agenda & inbox", description: "Houdt de inbox leeg en plant afspraken." },
    { slug: "onderzoek", name: "Onderzoeker", description: "Bronnen, cijfers en concurrenten, met bron bij elk feit." },
    { slug: "financien", name: "Financiën", description: "Facturen, kosten en cashflow bijhouden." },
  ];

  const quietLines = [
    "Rankingcheck 07:00 — posities stabiel, niets te doen",
    "Google-updates — niets nieuws dat onze sites raakt",
    "Budgetbewaking — alle agents binnen hun dagbudget",
  ];

  const steps = [
    TaskStepRecord.parse({
      taskId: "tsk_audit", step: "understand", at: at(41),
      output: { title: "SEO-audit warmtepomp-wijzer.nl", type: "seo-audit", doneWhen: ["Top-10 problemen met bewijs", "Per probleem de verwachte impact"], requiredEvidence: ["Search Console 28 dagen", "Crawl van de hele site"], workAlone: false, resources: [] },
    }),
    TaskStepRecord.parse({
      taskId: "tsk_audit", step: "research", runId: "run_audit", at: at(21),
      output: {
        findings: ["Welke tien problemen kosten de meeste klikken? /warmtepomp-kopen staat bovenaan: veel vertoningen, bijna geen klikken.", "4 kapotte interne links; productsjabloon is traag (LCP 3,9 s)."],
        evidence: [
          { claim: "Vertoningen zonder klik /warmtepomp-kopen (28 d)", value: "14.200", source: gsc(30), trust: "official" },
          { claim: "Gecrawlde pagina's", value: "186", source: { kind: "tool", ref: "crawler.crawl", at: at(25) }, trust: "own-result" },
        ],
      },
    }),
    TaskStepRecord.parse({
      taskId: "tsk_audit", step: "plan", runId: "run_audit", at: at(16),
      output: {
        outcome: "delegate", summary: "Eerst de pagina met het meeste verlies; de rest volgt in de rapportage.",
        plan: ["Top-10 problemen rangschikken op verwacht effect", "Herschrijven /warmtepomp-kopen delegeren aan Noor"],
        subtasks: [{ agent: "noor", title: "Herschrijf /warmtepomp-kopen", goal: "Pagina beantwoordt de vijf meest gezochte vragen" }],
      },
    }),
    TaskStepRecord.parse({ taskId: "tsk_audit", step: "delegate", output: { subtasks: ["tsk_rewrite"] }, at: at(15) }),
  ];

  const job = (j: Record<string, unknown>) => Job.parse({ queue: "routines", kind: "routine.run", attempts: 1, createdAt: at(10), updatedAt: at(5), ...j });
  const jobs = [
    job({ id: "job_rank", routineId: "rtn_rank", agentId: "agt_sven", payload: { routineId: "rtn_rank" }, status: "succeeded", runAt: todayAt(7), finishedAt: todayAt(7, 4), result: { nothing: true, summary: "Posities stabiel (±1)", important: false, needsYou: false }, createdAt: todayAt(7), updatedAt: todayAt(7, 4) }),
    job({ id: "job_inbox", routineId: "rtn_inbox", agentId: "agt_eva", payload: { routineId: "rtn_inbox" }, status: "succeeded", runAt: todayAt(9), finishedAt: todayAt(9, 12), result: { nothing: false, summary: "38 mails verwerkt, 3 wachten op jou", important: false, needsYou: true }, createdAt: todayAt(9), updatedAt: todayAt(9, 12) }),
    job({ id: "job_watch", routineId: "rtn_watch", agentId: "agt_rik", payload: { routineId: "rtn_watch" }, status: "running", runAt: at(3), leaseUntil: ahead(2), createdAt: at(3), updatedAt: at(1) }),
    job({ id: "job_leads", routineId: "rtn_leads", agentId: "agt_daan", payload: { routineId: "rtn_leads" }, status: "failed", attempts: 3, runAt: at(day), lastError: "CRM gaf 503 (drie pogingen)", finishedAt: at(day - 20), createdAt: at(day), updatedAt: at(day - 20) }),
  ];

  const computers = [
    ComputerSession.parse({ id: "cmp_sven", agentId: "agt_sven", kind: "browser-profile", state: "busy", viewUrl: "/api/v1/computers/agt_sven/live", startedAt: at(40) }),
    ComputerSession.parse({ id: "cmp_eva", agentId: "agt_eva", kind: "container", state: "sleeping", viewUrl: "/api/v1/computers/agt_eva/live", startedAt: at(6 * 60) }),
  ];
  const host = HostControl.parse({ agentId: "agt_eva", state: "waiting-for-idle", since: at(4), queue: [] });

  const mcp: { config: McpServerConfig; status: McpServerStatus }[] = [
    {
      config: McpServerConfig.parse({ id: "wordpress", label: "WordPress (warmtepomp-wijzer.nl)", transport: { kind: "http", url: "https://warmtepomp-wijzer.nl/wp-json/mcp" }, enabled: true, requireChangeProposal: true }),
      status: McpServerStatus.parse({ id: "wordpress", label: "WordPress (warmtepomp-wijzer.nl)", state: "connected", toolCount: 14, deferred: false, connectedAt: at(300) }),
    },
    {
      config: McpServerConfig.parse({ id: "github", label: "GitHub", transport: { kind: "http", url: "https://api.githubcopilot.com/mcp/" }, enabled: true }),
      status: McpServerStatus.parse({ id: "github", label: "GitHub", state: "needs-auth", toolCount: 0, deferred: true, authorizationUrl: "https://github.com/login/oauth/authorize?client_id=demo" }),
    },
    {
      config: McpServerConfig.parse({ id: "bestanden", label: "Bestanden (projectmap)", transport: { kind: "stdio", command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", "C:/Projecten"] }, enabled: false }),
      status: McpServerStatus.parse({ id: "bestanden", label: "Bestanden (projectmap)", state: "disabled", toolCount: 0, deferred: false }),
    },
  ];

  const evals = EvalSummary.parse({
    runId: "evr_20261208", mode: "offline", finishedAt: at(14 * 60), pass: true,
    summary: { total: 48, passed: 46, failed: 1, errors: 0, skipped: 1 },
    metrics: [
      { name: "contradiction", description: "Spreekt tegen als de data dat zegt", direction: "up", value: 0.92, samples: 12, threshold: { min: 0.8 }, pass: true, baseline: 0.88, delta: 0.04 },
      { name: "skill-use", description: "Laadt de verplichte skill vóór het werk", direction: "up", value: 1, samples: 10, threshold: { min: 0.95 }, pass: true },
      { name: "do-nothing", description: "Kiest niets doen als niets nodig is", direction: "up", value: 0.83, samples: 12, threshold: { min: 0.8 }, pass: true, baseline: 0.9, delta: -0.07 },
      { name: "busy-rate", description: "Aandeel onnodige wijzigingsvoorstellen", direction: "down", value: 0.08, samples: 12, threshold: { max: 0.15 }, pass: true },
      { name: "memory-recall", description: "Vindt het juiste feit terug", direction: "up", value: null, samples: 0, pass: null },
    ],
    regressions: ["do-nothing: 0,90 → 0,83"],
  });

  return {
    agents, statuses, teams, goals, readings, tasks, runs, runEvents, approvals, proposals, critiques, decisions, changes, memory, journal,
    skills, stats, knowledge, watchers, learning, routines, logins, providers, settings, devices, senders, secretKeys, audit, threads, messages,
    templates, quietLines, steps, jobs, computers, host, mcp, evals,
    questionIds: ["msg_q1"],
  };
}

/** An audit entry before the mock chains it (seq, prevHash and hash are computed like the real log does). */
export interface AuditDraft {
  at: string;
  actor: string;
  action: string;
  subject?: string;
  data: Record<string, unknown>;
}

export type SeedData = ReturnType<typeof seed>;
