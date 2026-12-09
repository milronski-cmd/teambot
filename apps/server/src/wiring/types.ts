import type {
  AgentDefinition,
  AgentRegistry,
  AgentRuntime,
  Approval,
  ApprovalService,
  AuditLog,
  BudgetService,
  ChangeLedger,
  ChangeRecord,
  ChannelSettings,
  Clock,
  ComputerService,
  Decision,
  DecisionCouncil,
  DecisionRecord,
  Device,
  EventBus,
  ExternalAgentDriver,
  GoalService,
  JobHandler,
  KnowledgeService,
  Login,
  McpHub,
  MemoryService,
  ModelGateway,
  Notifier,
  Orchestrator,
  OutboundMessage,
  ProviderSettings,
  PushTestResult,
  Scheduler,
  Settings,
  SkillService,
  Task,
  ThreadStore,
  ToolCallDescriber,
  ToolDescriptor,
  ToolGate,
  ToolHandler,
  Vault,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import type { LocalEmbeddingService, ServerApprovalService, ServerChannelGateway, ServerToolGate, ServerVault } from "../services.ts";

/**
 * The factories of the platform packages, typed structurally with what the composition root passes and calls.
 * `wiring/packages.ts` binds them to the real packages (`satisfies PackageFactories`); tests pass fakes. Methods are
 * declared in method syntax on purpose: a package may accept a wider deps object than the one passed here.
 */
/** A tool and its approval-card phrase (describeCall), as its package hands it over. */
export type PlatformTool = { descriptor: ToolDescriptor; handler: ToolHandler; describeCall?: ToolCallDescriber };
type Locale = Settings["locale"];
type Lifecycle = { close?(): void | Promise<void> };

export type AuditHandle = AuditLog;
export type VaultHandle = ServerVault & { ensureKey?(): Promise<void> };
export type BudgetHandle = BudgetService & { prune(beforeIso: string): number };
export type ApprovalsHandle = ServerApprovalService & { expire(id: string): Approval | undefined; sweep(): number; prune(beforeIso: string): number };
export type GateHandle = ServerToolGate & { prune(cutoffs: Record<string, string>): number };
export type SchedulerHandle = Scheduler;
export type RegistryHandle = AgentRegistry & {
  sync?(): unknown;
  watch?(): () => void;
  ensureChiefOfStaff?(): AgentDefinition;
  useStatusSources?(sources: {
    runtime?: Pick<AgentRuntime, "list">;
    tasks?: { listTasks(filter?: { agentId?: string; status?: Task["status"][] }): Task[] };
    budget?: Pick<BudgetService, "spent" | "allow">;
  }): void;
};
/** relabel(): goal-check routines follow a new Settings.locale (the real goal service has it). */
export type GoalsHandle = GoalService & { relabel?(): number };
export type MemoryHandle = MemoryService & { flush?(): Promise<void>; syncFiles?(): number };
export type CouncilHandle = DecisionCouncil & { get(decisionId: string): DecisionRecord | undefined; markExecuted(decisionId: string): Decision } & Lifecycle;
export type LedgerHandle = ChangeLedger & { measureTask(changeId: string): string | undefined };
export type SkillsHandle = SkillService & { refresh?(): void; watch?(): () => void } & Lifecycle;
export type KnowledgeHandle = KnowledgeService & { syncRoutines?(): void } & Lifecycle;
export type ComputerHandle = ComputerService & {
  checkLogins(opts?: { live?: boolean; signal?: AbortSignal }): Promise<{ loginId: string; status: Login["status"]; changed: boolean }[]>;
  workspace(agentId: string): string;
  close(): Promise<void>;
};
export type McpHandle = McpHub & { close(): Promise<void> };
export type RuntimeHandle = AgentRuntime & { recover(): unknown; close(): Promise<void> };
export type OrchestratorHandle = Orchestrator & { start(opts?: { watchdogMs?: number }): unknown; stop(): void; tools(): PlatformTool[] };
export type NotifierHandle = Notifier & {
  flushSummary(): Promise<{ count: number; text?: string }>;
  notifyFromAgent(
    agent: { id: string; name: string },
    notice: { title: string; body?: string; reason: "info" | "important-change"; priority?: "low" | "normal" | "high" },
    ctx?: { runId?: string; taskId?: string },
  ): "alert" | "summary" | "duplicate" | "rate-limited";
  testPush?(): Promise<PushTestResult["results"]>;
  close(): void;
};
export type GatewayHandle = ServerChannelGateway & {
  pushTargets(): Device[];
  sendToOwners(m: { text: string; actions?: { id: string; label: string }[]; group?: string; priority?: OutboundMessage["priority"] }): Promise<number>;
  closeActions(group: string, note: string): Promise<void>;
};
export type WakeTimerHandle = { set(at: Date): Promise<void>; clear(): Promise<void> };
/** Phone push (gateway): APNs key and VAPID key pair live in the vault under these logins. */
type ApnsConfig = { loginId: string; keyId?: string; teamId?: string; topic?: string; environment?: "production" | "sandbox" };
export type PushConfig = {
  /** A getter is read on every send (Settings.push.apns, saved in the dashboard). */
  apns?: ApnsConfig | (() => ApnsConfig | undefined);
  webPush?: { subject: string; loginId?: string; extraHosts?: string[] };
};

type Promptable = { promptsDir?: string; now?: Clock };
/**
 * Settings.locale as a getter: every text the engine writes for the person is in this language, read when it is written
 * (CONTRACT-DECISIONS section 16).
 */
type PersonLocale = () => Locale;
/** Packages that also take a fixed locale (tests) declare this. */
type LocaleOrGetter = Locale | PersonLocale;

export interface PackageFactories {
  // @teambot/security
  createAuditLog(d: { db: Db; now?: Clock; anchorPath?: string }): AuditHandle;
  createVault(d: { db: Db; dir: string; events?: EventBus; audit?: AuditLog; now?: Clock }): VaultHandle;
  createBudgetService(d: { db: Db; events?: EventBus; agents?: Pick<AgentRegistry, "get" | "teams">; now?: Clock }): BudgetHandle;
  createApprovalService(d: { db: Db; events?: EventBus; audit?: AuditLog; scheduler?: Pick<Scheduler, "signal">; now?: Clock }): ApprovalsHandle;
  createToolGate(d: {
    db: Db;
    events: EventBus;
    audit: AuditLog;
    approvals: ApprovalsHandle;
    budget?: BudgetService;
    vault?: Pick<Vault, "logins" | "getSecret">;
    changes?: Pick<ChangeLedger, "authorize" | "markApplied" | "get">;
    agents?: Pick<AgentRegistry, "get">;
    policy?: () => { denyTools?: string[] };
    locale?: PersonLocale;
    now?: Clock;
  }): GateHandle;
  createSecuritySweep(d: { approvals: ApprovalsHandle; gate?: GateHandle; budget?: BudgetHandle; now?: Clock }): { handler: JobHandler };
  // @teambot/drivers
  createDrivers(d?: { db?: Db; bus?: EventBus; promptsDir?: string; now?: Clock; locale?: PersonLocale }): ExternalAgentDriver[];
  // @teambot/providers
  createModelGateway(d: {
    getRouting: () => { roles: Settings["routing"] };
    getProviders?: () => Record<string, Partial<ProviderSettings>>;
    getSecret?: (loginId: string) => Promise<Record<string, string> | undefined>;
    events?: EventBus;
    budget?: BudgetService;
    drivers?: readonly ExternalAgentDriver[];
    db?: Db;
    modelsDir?: string;
    allowModelDownload?: () => boolean;
    imageDirs?: () => readonly string[];
    locale?: PersonLocale;
    now?: Clock;
  }): ModelGateway & { localEmbedding?: LocalEmbeddingService };
  // @teambot/automation
  createScheduler(d: {
    db: Db;
    bus: EventBus;
    notifier?: Pick<Notifier, "notify">;
    orchestrator?: Pick<Orchestrator, "submit" | "getTask" | "cancel"> & Partial<Pick<Orchestrator, "listTasks">>;
    goals?: Pick<GoalService, "get">;
    wakeTimer?: WakeTimerHandle;
    locale?: LocaleOrGetter;
    timezone?: string;
  } & Promptable): SchedulerHandle;
  createWindowsWakeTimer(opts?: { taskName?: string }): WakeTimerHandle;
  // @teambot/orchestrator
  createAgentRegistry(d: { db: Db; events?: EventBus; models?: ModelGateway; agentsDir?: string; templatesDir?: string; locale?: () => Locale } & Promptable): RegistryHandle;
  createThreadStore(d: { db: Db; events?: EventBus; now?: Clock }): ThreadStore;
  createGoalService(
    d: { db: Db; events?: EventBus; scheduler?: Pick<Scheduler, "routines" | "upsertRoutine" | "removeRoutine">; registry?: Pick<AgentRegistry, "chiefOfStaff">; locale?: LocaleOrGetter } & Promptable,
  ): GoalsHandle;
  createOrchestrator(
    d: {
      db: Db;
      events: EventBus;
      registry: AgentRegistry;
      runtime: AgentRuntime;
      scheduler: Scheduler;
      models?: ModelGateway;
      threads?: ThreadStore;
      goals?: GoalsHandle;
      memory?: Pick<MemoryService, "contextFor">;
      skills?: Pick<SkillService, "list">;
      notifier?: Pick<Notifier, "notify">;
      budget?: Pick<BudgetService, "allow" | "spent">;
      changes?: Pick<ChangeLedger, "list">;
      locale?: LocaleOrGetter;
      limits?: { chatHistory?: number };
    } & Promptable,
  ): OrchestratorHandle;
  // @teambot/memory
  createMemoryService(d: { db: Db; models?: ModelGateway; events?: EventBus; agents?: Pick<AgentRegistry, "get">; memoryDir?: string } & Promptable): MemoryHandle;
  createMemoryTools(memory: MemoryHandle, opts?: { promptsDir?: string }): PlatformTool[];
  // @teambot/council
  createDecisionCouncil(
    d: { db: Db; events: EventBus; models: Pick<ModelGateway, "generate" | "resolve">; agents: Pick<AgentRegistry, "get">; approvals: Pick<ApprovalService, "request">; memory?: Pick<MemoryService, "search">; locale?: PersonLocale } & Promptable,
  ): CouncilHandle;
  createChangeLedger(
    d: {
      db: Db;
      events: EventBus;
      createTask: Orchestrator["submit"];
      scheduler?: Pick<Scheduler, "enqueue" | "registerHandler">;
      memory?: Pick<MemoryService, "write">;
      agents?: Pick<AgentRegistry, "get">;
      measure?: (record: ChangeRecord) => Promise<number | undefined>;
      decisions?: Pick<CouncilHandle, "get" | "markExecuted">;
      models: Pick<ModelGateway, "generate" | "resolve">;
      locale?: PersonLocale;
    } & Promptable,
  ): LedgerHandle;
  createCouncilTools(d: { council: CouncilHandle; ledger: LedgerHandle } & Promptable): PlatformTool[];
  // @teambot/skills
  createSkillService(
    d: {
      db: Db;
      home: string;
      bus?: EventBus;
      models?: ModelGateway;
      tools?: Pick<ToolGate, "toolsFor">;
      scheduler?: Pick<Scheduler, "routines">;
      agents?: Pick<AgentRegistry, "list">;
      notifier?: Pick<Notifier, "notify">;
      builtinDir?: string;
      locale?: LocaleOrGetter;
    } & Promptable,
  ): SkillsHandle;
  createSkillTools(skills: SkillsHandle, opts?: { promptsDir?: string; locale?: Locale }): PlatformTool[];
  // @teambot/knowledge
  createKnowledgeService(
    d: { db: Db; models: ModelGateway; events?: EventBus; scheduler?: Scheduler; vault?: Vault; agents?: AgentRegistry; memory?: MemoryService; skills?: SkillService; language?: Locale; locale?: PersonLocale; timeZone?: string } & Promptable,
  ): KnowledgeHandle;
  createKnowledgeTools(knowledge: KnowledgeHandle, opts?: { promptsDir?: string }): PlatformTool[];
  // @teambot/computer
  createComputerService(
    d: {
      events: EventBus;
      vault: Vault;
      agents?: Pick<AgentRegistry, "get">;
      approvals?: Pick<ApprovalService, "request" | "waitFor" | "get">;
      audit?: Pick<AuditLog, "append">;
      scheduler?: Pick<Scheduler, "registerHandler">;
      config?: { home?: string; language?: Locale };
      locale?: PersonLocale;
    } & Promptable,
  ): ComputerHandle;
  // @teambot/mcp
  createMcpHub(d: { db: Db; vault: Vault; events?: EventBus; agents?: Pick<AgentRegistry, "get">; approvals?: Pick<ApprovalService, "waitFor">; notifier?: Pick<Notifier, "notify">; now?: Clock; locale?: LocaleOrGetter }): McpHandle;
  // @teambot/engine
  createAgentRuntime(
    d: {
      bus: EventBus;
      db: Db;
      models: ModelGateway;
      tools: ToolGate;
      skills?: SkillService;
      memory?: MemoryService;
      knowledge?: KnowledgeService;
      budget?: BudgetService;
      approvals?: ApprovalService;
      threads?: ThreadStore;
      drivers?: ExternalAgentDriver[];
      mcp?: McpHub;
      workdirFor?: (agent: AgentDefinition) => string;
      locale?: PersonLocale;
    } & Promptable,
  ): RuntimeHandle;
  // @teambot/gateway
  createChannelGateway(d: {
    db: Db;
    bus?: EventBus;
    vault?: Pick<Vault, "getSecret">;
    orchestrator?: Pick<Orchestrator, "chat">;
    approvals?: Pick<ApprovalService, "decide">;
    audit?: Pick<AuditLog, "append">;
    channels?: ChannelSettings;
    pairingBaseUrl?: () => string | string[] | undefined;
    locale?: () => Locale;
    mediaDir?: string;
    promptsDir?: string;
    now?: Clock;
  }): GatewayHandle;
  createNotifier(d: {
    db: Db;
    bus?: EventBus;
    gateway?: Pick<GatewayHandle, "pushTargets" | "setPushToken" | "sendToOwners" | "closeActions">;
    approvals?: Pick<ApprovalService, "pending">;
    vault?: Pick<Vault, "getSecret" | "setSecret" | "upsertLogin">;
    settings?: () => Partial<Settings["notifications"]>;
    timeZone?: string;
    locale?: () => Locale;
    push?: PushConfig;
    now?: Clock;
  }): NotifierHandle;
  createGatewayTools(notifier: NotifierHandle, opts?: { promptsDir?: string }): PlatformTool[];
  createSummaryJob(notifier: Pick<NotifierHandle, "flushSummary">, opts?: { locale?: () => Locale }): JobHandler;
}
