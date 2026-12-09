import { join } from "node:path";
import {
  APNS_LOGIN_ID,
  JOB_KIND,
  WAKE_TASK_NAME,
  nowIso,
  systemClock,
  systemRoutineId,
  type ChangeRecord,
  type Clock,
  type EventBus,
  type ExternalAgentDriver,
  type JobHandler,
  type KpiReading,
  type ModelGateway,
  type Notifier,
  type Orchestrator,
  type Routine,
  type RoutineResult,
} from "@teambot/contracts";
import { EventLog, type Db } from "@teambot/store";
import { createTranslator, type Locale, type Translate } from "./i18n.ts";
import { homePaths, resourcePaths } from "./paths.ts";
import type { Services, SettingsStore } from "./services.ts";
import { createSettingsStore } from "./settings-store.ts";
import type { GoalsHandle, OrchestratorHandle, PackageFactories, PlatformTool, PushConfig, RegistryHandle, WakeTimerHandle } from "./wiring/types.ts";

export type { PackageFactories, PlatformTool } from "./wiring/types.ts";

export interface WireOptions {
  db: Db;
  /** TEAMBOT_HOME: agents/, skills/, memory/, vault/, computers/, media/ live under it. */
  home: string;
  /** Root with prompts/<package>/, templates/agents/ and skills/ (repo root in dev, resources/ when installed). */
  resourcesDir: string;
  factories: PackageFactories;
  now?: Clock;
  bus?: EventBus;
  settings?: SettingsStore;
  /** Replaces the real ModelGateway (evals pass a scripted one). */
  models?: ModelGateway;
  /** Replaces createDrivers() (tests and evals pass none). */
  drivers?: ExternalAgentDriver[];
  /** Built-in skills; default `<resourcesDir>/skills`. Evals pass an empty folder so only the scenario's own skills exist. */
  builtinSkillsDir?: string;
  /** Windows wake timers for routines with wakePc; default on win32 only. false = none. */
  wakeTimer?: WakeTimerHandle | false;
  /** Addresses phones can reach the engine at, best first (pairing QR codes); none while network access is off. */
  baseUrl?: () => string | string[] | undefined;
  /** Phone push senders; default: APNs from Settings.push.apns with the key in the vault (APNS_LOGIN_ID). */
  push?: PushConfig;
  timeZone?: string;
  log?: (line: string) => void;
}

export interface Wiring {
  services: Services;
  /** Startup order of WIRING.md section 3 (steps 2-7); the caller holds the lock and listens afterwards. */
  start(): Promise<void>;
  /** Shutdown order of WIRING.md section 4 (steps 2-6); the caller closes HTTP before and the db after. */
  stop(): Promise<void>;
}

/** System jobs the composition root owns, each with a routine (no agent, quiet when there is nothing). */
export const SYSTEM_ROUTINES: readonly { kind: string; nameKey: string; cron: string }[] = [
  { kind: JOB_KIND.memoryDream, nameKey: "routineMemoryDream", cron: "30 3 * * *" },
  { kind: JOB_KIND.skillsCurate, nameKey: "routineSkillsCurate", cron: "0 4 * * 0" },
  { kind: JOB_KIND.summaryFlush, nameKey: "routineSummary", cron: "0 8 * * *" },
  { kind: JOB_KIND.approvalsSweep, nameKey: "routineSecuritySweep", cron: "15 * * * *" },
  { kind: JOB_KIND.loginsCheck, nameKey: "routineLoginsCheck", cron: "0 7 * * *" },
];

/** RoutineResult of a maintenance job: quiet when every count is zero, else one summary line. */
export function quietResult(counts: Record<string, number>, summary: string): RoutineResult {
  const busy = Object.values(counts).some((v) => v !== 0);
  return busy ? { nothing: false, important: false, needsYou: false, summary } : { nothing: true, important: false, needsYou: false };
}

/**
 * Glue A: the measured value of a change = the newest KpiReading of a goal KPI whose `measure` equals the change's
 * metric, taken at or after measureAt. undefined when there is none (the ledger then asks the owning agent).
 */
export function measureFromReadings(goals: Pick<GoalsHandle, "list" | "readings">, record: Pick<ChangeRecord, "metric" | "measureAt">): number | undefined {
  const from = record.measureAt ? Date.parse(record.measureAt) : Number.NEGATIVE_INFINITY;
  let best: KpiReading | undefined;
  for (const goal of goals.list()) {
    for (const kpi of goal.kpis) {
      if (kpi.measure !== record.metric) continue;
      for (const r of goals.readings(goal.id, kpi.id)) {
        if (Date.parse(r.at) < from) continue;
        if (!best || Date.parse(r.at) > Date.parse(best.at)) best = r;
      }
    }
  }
  return best?.value;
}

const notSet = (what: string) => new Error(`${what} is used before the engine started`);

/**
 * The one composition of all platform packages (WIRING.md), used by startEngine and by evals. Factories only store
 * their deps; cycles go through forwarding objects that are set before start().
 */
export function wireServices(opts: WireOptions): Wiring {
  const f = opts.factories;
  const now = opts.now ?? systemClock;
  const log = opts.log ?? ((line: string) => console.log(line));
  const db = opts.db;
  const home = homePaths(opts.home);
  const res = resourcePaths(opts.resourcesDir);
  const prompts = (pkg: string) => join(res.prompts, pkg);
  const timeZone = opts.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;

  // 1. db, bus, settings
  const bus = opts.bus ?? new EventLog(db, { now });
  const stored = opts.settings ?? createSettingsStore({ db, now });
  // A new Settings.locale also renames what the engine named for the person (system, goal-check and watcher routines).
  const settings: SettingsStore = {
    get: () => stored.get(),
    save(next) {
      const before = stored.get().locale;
      const saved = stored.save(next);
      if (saved.locale !== before) relabel();
      return saved;
    },
  };
  /** Settings.locale: the language of everything the engine writes for the person (CONTRACT-DECISIONS section 16). */
  const locale = () => settings.get().locale;
  const translators = new Map<Locale, Translate>();
  const translatorFor = (l: Locale): Translate => {
    let tr = translators.get(l);
    if (!tr) translators.set(l, (tr = createTranslator(l)));
    return tr;
  };
  const t: Translate = (key, vars) => translatorFor(locale())(key, vars);

  // Forwarding objects (cycles): nothing calls them before start().
  let registryRef: RegistryHandle | undefined;
  let orchestratorRef: OrchestratorHandle | undefined;
  let goalsRef: GoalsHandle | undefined;
  let notifierRef: Notifier | undefined;
  const orch = () => orchestratorRef ?? (() => { throw notSet("orchestrator"); })();
  const fwd = {
    registry: { get: (id: string) => registryRef?.get(id), teams: () => registryRef?.teams() ?? [] },
    orchestrator: {
      submit: ((a, from) => orch().submit(a, from)) as Orchestrator["submit"],
      getTask: (id: string) => orchestratorRef?.getTask(id),
      cancel: (id: string) => orch().cancel(id),
      listTasks: ((filter) => orchestratorRef?.listTasks(filter) ?? []) as Orchestrator["listTasks"],
    },
    goals: { get: (id: string) => goalsRef?.get(id) },
    notifier: { notify: (n: Parameters<Notifier["notify"]>[0]) => notifierRef?.notify(n) },
  };

  // 2-4. audit, vault, budget
  const audit = f.createAuditLog({ db, now, anchorPath: home.auditAnchor });
  const vault = f.createVault({ db, dir: home.vault, events: bus, audit, now });
  const budget = f.createBudgetService({ db, events: bus, agents: fwd.registry, now });
  // 5-6. drivers, models
  // Settings hold no per-driver options yet, so the drivers look their CLIs up on PATH.
  const drivers = opts.drivers ?? f.createDrivers({ db, bus, promptsDir: prompts("drivers"), now, locale });
  const models: ModelGateway & { localEmbedding?: Services["embeddings"] } =
    opts.models ??
    f.createModelGateway({
      getRouting: () => ({ roles: settings.get().routing }),
      getProviders: () => settings.get().providers,
      getSecret: (loginId) => vault.getSecret(loginId),
      events: bus,
      budget,
      drivers,
      db,
      modelsDir: home.models,
      allowModelDownload: () => settings.get().embeddings.allowModelDownload,
      // Images may only be read from attachments and the agents' own workspaces.
      imageDirs: () => [home.media, home.computers],
      locale,
      now,
    });
  // 7. scheduler; the root's system handlers go in first so a package that registers its own (computer) wins.
  const wakeTimer = opts.wakeTimer === undefined ? (process.platform === "win32" ? f.createWindowsWakeTimer({ taskName: WAKE_TASK_NAME }) : undefined) : opts.wakeTimer || undefined;
  const scheduler = f.createScheduler({
    db,
    bus,
    notifier: fwd.notifier,
    orchestrator: fwd.orchestrator,
    goals: fwd.goals,
    locale,
    timezone: timeZone,
    promptsDir: prompts("automation"),
    now,
    ...(wakeTimer ? { wakeTimer } : {}),
  });
  const late: { [K in "memory" | "skills" | "computer" | "summary" | "sweep"]?: JobHandler } = {};
  for (const [kind, key] of [
    [JOB_KIND.memoryDream, "memory"],
    [JOB_KIND.skillsCurate, "skills"],
    [JOB_KIND.loginsCheck, "computer"],
    [JOB_KIND.summaryFlush, "summary"],
    [JOB_KIND.approvalsSweep, "sweep"],
  ] as const) {
    scheduler.registerHandler(kind, (job, ctl) => {
      const h = late[key];
      if (!h) throw notSet(kind);
      return h(job, ctl);
    });
  }

  // 8-11. approvals, registry, threads, memory
  const approvals = f.createApprovalService({ db, events: bus, audit, scheduler, now });
  const registry = f.createAgentRegistry({ db, events: bus, models, agentsDir: home.agents, templatesDir: res.templates, promptsDir: prompts("orchestrator"), locale, now });
  registryRef = registry;
  const threads = f.createThreadStore({ db, events: bus, now });
  const memory = f.createMemoryService({ db, models, events: bus, agents: registry, memoryDir: home.memory, promptsDir: prompts("memory"), now });
  // 12-13. council before the ledger (the ledger marks decisions executed)
  const council = f.createDecisionCouncil({ db, events: bus, models, agents: registry, approvals, memory, promptsDir: prompts("council"), locale, now });
  const ledger = f.createChangeLedger({
    db,
    events: bus,
    createTask: fwd.orchestrator.submit,
    scheduler,
    memory,
    agents: registry,
    measure: async (record) => (goalsRef ? measureFromReadings(goalsRef, record) : undefined),
    decisions: council,
    models,
    promptsDir: prompts("council"),
    locale,
    now,
  });
  // 14. gate; the person's never-list is read on every call
  const toolGate = f.createToolGate({
    db,
    events: bus,
    audit,
    approvals,
    budget,
    vault,
    changes: ledger,
    agents: registry,
    policy: () => ({ denyTools: settings.get().security.denyTools }),
    locale,
    now,
  });
  // 15-18. skills, knowledge, computer, mcp
  const skills = f.createSkillService({
    db,
    home: opts.home,
    bus,
    models,
    tools: toolGate,
    scheduler,
    agents: registry,
    notifier: fwd.notifier,
    builtinDir: opts.builtinSkillsDir ?? res.skills,
    promptsDir: prompts("skills"),
    locale,
    now,
  });
  const knowledge = f.createKnowledgeService({
    db,
    models,
    events: bus,
    scheduler,
    vault,
    agents: registry,
    memory,
    skills,
    promptsDir: prompts("knowledge"),
    language: locale(),
    locale,
    timeZone,
    now,
  });
  const computer = f.createComputerService({
    events: bus,
    vault,
    agents: registry,
    approvals,
    audit,
    scheduler,
    config: { home: home.computers, language: locale() },
    locale,
    promptsDir: prompts("computer"),
    now,
  });
  const mcp = f.createMcpHub({ db, vault, events: bus, agents: registry, approvals, notifier: fwd.notifier, now, locale });
  // 19. runtime
  const runtime = f.createAgentRuntime({
    bus,
    db,
    models,
    tools: toolGate,
    skills,
    memory,
    knowledge,
    budget,
    approvals,
    threads,
    drivers,
    mcp,
    promptsDir: prompts("engine"),
    workdirFor: (agent) => computer.workspace(agent.id),
    locale,
    now,
  });
  // 20-21. goals, orchestrator; chat history comes from the thread store, not the orchestrator
  const goals = f.createGoalService({ db, events: bus, scheduler, registry, promptsDir: prompts("orchestrator"), locale, now });
  goalsRef = goals;
  const orchestrator = f.createOrchestrator({
    db,
    events: bus,
    registry,
    runtime,
    scheduler,
    models,
    threads,
    goals,
    memory,
    skills,
    notifier: fwd.notifier,
    budget,
    changes: ledger,
    promptsDir: prompts("orchestrator"),
    locale,
    limits: { chatHistory: 0 },
    now,
  });
  orchestratorRef = orchestrator;
  registry.useStatusSources?.({ runtime, tasks: orchestrator, budget });
  // 22-23. gateway, notifier
  const gateway = f.createChannelGateway({
    db,
    bus,
    vault,
    orchestrator,
    approvals,
    audit,
    channels: settings.get().channels,
    locale,
    mediaDir: home.media,
    promptsDir: prompts("gateway"),
    now,
    ...(opts.baseUrl ? { pairingBaseUrl: opts.baseUrl } : {}),
  });
  // Read on every push: ids saved in the dashboard and a new key in the vault apply without a restart.
  const apnsFromSettings = () => {
    const a = settings.get().push.apns;
    return a.keyId && a.teamId && a.bundleId ? { loginId: APNS_LOGIN_ID, keyId: a.keyId, teamId: a.teamId, topic: a.bundleId } : undefined;
  };
  const notifier = f.createNotifier({
    db,
    bus,
    gateway,
    approvals,
    vault,
    settings: () => settings.get().notifications,
    timeZone,
    locale,
    now,
    push: { apns: apnsFromSettings, ...opts.push },
  });
  notifierRef = notifier;

  // Platform tools from their owners (the engine registers task_report and ask_user itself; MCP tools come at start).
  const tools: PlatformTool[] = [
    ...f.createMemoryTools(memory, { promptsDir: prompts("memory") }),
    ...f.createSkillTools(skills, { promptsDir: prompts("skills"), locale: locale() }),
    ...f.createCouncilTools({ council, ledger, promptsDir: prompts("council"), now }),
    ...orchestrator.tools(),
    ...f.createKnowledgeTools(knowledge, { promptsDir: prompts("knowledge") }),
    ...f.createGatewayTools(notifier, { promptsDir: prompts("gateway") }),
    ...computer.tools(),
  ];
  for (const t of tools) {
    try {
      toolGate.register(t.descriptor, t.handler, t.describeCall ? { describeCall: t.describeCall } : {});
    } catch (err) {
      log(`[wire] tool ${t.descriptor.id} not registered: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  late.memory = async () => {
    const r = await memory.dream();
    const counts = { merged: r.merged, promoted: r.promoted, expired: r.expired, lessons: r.lessons };
    return quietResult(counts, t("dreamSummary", counts));
  };
  late.skills = async () => {
    const r = await skills.curate();
    return quietResult(r, t("curateSummary", r));
  };
  late.computer = async (): Promise<RoutineResult> => {
    const broken = (await computer.checkLogins()).filter((c) => c.changed && c.status !== "ok");
    if (broken.length === 0) return { nothing: true, important: false, needsYou: false };
    return { nothing: false, important: false, needsYou: true, summary: t("loginsNeedYou", { list: broken.map((b) => `${b.loginId} (${b.status})`).join(", ") }) };
  };
  late.summary = f.createSummaryJob(notifier, { locale });
  late.sweep = f.createSecuritySweep({ approvals, gate: toolGate, budget, now }).handler;

  const services: Services = {
    bus,
    settings,
    models,
    runtime,
    orchestrator,
    registry,
    threads,
    council,
    ledger,
    memory,
    skills,
    knowledge,
    scheduler,
    approvals,
    vault,
    audit,
    budget,
    computer,
    mcp,
    gateway,
    notifier,
    toolGate,
    ...(models.localEmbedding ? { embeddings: models.localEmbedding } : {}),
  };

  /** The engine's own name for a system routine in every language: a name not among these was chosen by the person. */
  const engineNames = (key: string) => (["nl", "en"] as const).map((l) => translatorFor(l)(key));
  /** Creates missing system routines; an existing one keeps the person's own name but follows Settings.locale otherwise. */
  const ensureSystemRoutines = () => {
    const existing = new Map(scheduler.routines().map((r) => [r.id, r]));
    for (const sys of SYSTEM_ROUTINES) {
      const id = systemRoutineId(sys.kind);
      const prev = existing.get(id);
      if (prev) {
        const name = t(sys.nameKey);
        if (prev.name !== name && engineNames(sys.nameKey).includes(prev.name)) scheduler.upsertRoutine({ ...prev, name });
        continue;
      }
      const routine: Routine = {
        id,
        name: t(sys.nameKey),
        trigger: { kind: "cron", expr: sys.cron, tz: timeZone },
        instruction: "",
        job: { kind: sys.kind, payload: {} },
        budget: {},
        catchUp: "run-once",
        wakePc: false,
        quietWhenNothing: true,
        enabled: true,
        createdAt: nowIso(now),
      };
      scheduler.upsertRoutine(routine);
    }
  };

  const unwatch: (() => void)[] = [];
  const step = async (name: string, fn: () => unknown, critical = false) => {
    try {
      await fn();
    } catch (err) {
      if (critical) throw err;
      log(`[wire] ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  let started = false;
  function relabel(): void {
    if (!started) return;
    for (const [name, fn] of [
      ["system routines", ensureSystemRoutines],
      ["goal routines", () => goals.relabel?.()],
      ["knowledge routines", () => knowledge.syncRoutines?.()],
    ] as const) {
      try {
        fn();
      } catch (err) {
        log(`[wire] relabel ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  return {
    services,
    async start() {
      if (started) return;
      started = true;
      await step("vault.key", () => vault.ensureKey?.(), true);
      await step("runtime.recover", () => runtime.recover(), true);
      await step("registry.sync", () => registry.sync?.());
      await step("registry.chief-of-staff", () => registry.ensureChiefOfStaff?.());
      await step("registry.watch", () => registry.watch && unwatch.push(registry.watch()));
      await step("skills.refresh", () => skills.refresh?.());
      await step("skills.watch", () => skills.watch && unwatch.push(skills.watch()));
      await step("knowledge.routines", () => knowledge.syncRoutines?.());
      // Servers connect in the background; their tools appear in the gate as each one finishes its handshake.
      await step("mcp.connect", () => {
        mcp.connectAll(toolGate).catch((err: unknown) => log(`[wire] mcp.connect failed: ${err instanceof Error ? err.message : String(err)}`));
      });
      await step("mcp.serve", () => mcp.serveTeamBotTools(toolGate));
      await step("gateway.configure", () => gateway.configure(settings.get().channels));
      await step("gateway.start", () => gateway.start());
      // Allowed and missing: the one-time download starts now, in the background, instead of during a first run.
      await step("embeddings.apply", () => services.embeddings?.apply());
      await step("orchestrator.start", () => orchestrator.start(), true);
      await step("system routines", ensureSystemRoutines);
      await step("goal routines", () => goals.relabel?.());
      await step("scheduler.start", () => scheduler.start(), true);
    },
    async stop() {
      await step("scheduler.stop", () => scheduler.stop());
      await step("orchestrator.stop", () => orchestrator.stop());
      for (const run of runtime.list({ status: ["running", "waiting-approval"] })) await step(`run ${run.id}`, () => runtime.stop(run.id));
      await step("runtime.close", () => runtime.close());
      await step("gateway.stop", () => gateway.stop());
      await step("notifier.close", () => notifier.close());
      await step("mcp.close", () => mcp.close());
      for (const d of drivers) await step(`driver ${d.id}`, () => d.close());
      await step("computer.close", () => computer.close());
      for (const u of unwatch.splice(0)) await step("unwatch", u);
      await step("memory.flush", () => memory.flush?.());
      await step("skills.close", () => skills.close?.());
      await step("knowledge.close", () => knowledge.close?.());
      await step("council.close", () => council.close?.());
    },
  };
}

/** Required exports of wiring/packages.ts; checked at load so a missing one fails at start, not at first use. */
export const FACTORY_NAMES = [
  "createAuditLog",
  "createVault",
  "createBudgetService",
  "createApprovalService",
  "createToolGate",
  "createSecuritySweep",
  "createDrivers",
  "createModelGateway",
  "createScheduler",
  "createWindowsWakeTimer",
  "createAgentRegistry",
  "createThreadStore",
  "createGoalService",
  "createOrchestrator",
  "createMemoryService",
  "createMemoryTools",
  "createDecisionCouncil",
  "createChangeLedger",
  "createCouncilTools",
  "createSkillService",
  "createSkillTools",
  "createKnowledgeService",
  "createKnowledgeTools",
  "createComputerService",
  "createMcpHub",
  "createAgentRuntime",
  "createChannelGateway",
  "createNotifier",
  "createGatewayTools",
  "createSummaryJob",
] as const satisfies readonly (keyof PackageFactories)[];

/**
 * Loads the real package factories (wiring/packages.ts) on demand, so tests and the demo backend that pass their own
 * factories never load the platform packages.
 */
export async function loadPackageFactories(specifier = new URL("./wiring/packages.ts", import.meta.url).href): Promise<PackageFactories> {
  const mod = (await import(specifier)) as { factories?: Partial<Record<string, unknown>> };
  const factories = mod.factories ?? {};
  const missing = FACTORY_NAMES.filter((name) => typeof factories[name] !== "function");
  if (missing.length > 0) throw new Error(`platform packages are missing factories: ${missing.join(", ")}`);
  return factories as unknown as PackageFactories;
}
