import type {
  AgentRegistry,
  AgentRuntime,
  Approval,
  ApprovalService,
  AuditLog,
  BudgetService,
  ChangeLedger,
  ChannelGateway,
  ComputerService,
  DecisionCouncil,
  Device,
  DeviceView,
  EventBus,
  KnowledgeService,
  LocalEmbeddingStatus,
  Login,
  McpHub,
  MemoryService,
  ModelGateway,
  Notifier,
  Orchestrator,
  PushTestResult,
  Scheduler,
  Settings,
  SkillService,
  ThreadStore,
  ToolGate,
  Vault,
} from "@teambot/contracts";

/**
 * The deciding actor for the audit log (contracts `actor.*`). The security package accepts it as an optional last
 * argument on its write methods; services that do not take it simply ignore the extra argument.
 */
type By = { by?: string };

export type ServerApprovalService = ApprovalService & {
  decide(id: string, approve: boolean, scope: Approval["scope"], via: NonNullable<Approval["decidedVia"]>, by?: string): Approval;
};

export type ServerVault = Vault & {
  upsertLogin(l: Login, by?: string): Login;
  setSecret(loginId: string, secret: Record<string, string>, by?: string): Promise<void>;
};

export type ServerToolGate = ToolGate & {
  stopAll(opts?: { reason?: string } & By): { aborted: number };
  resumeAll(opts?: By): void;
};

/** The local embedding model and its one-time download (ProvidersModelGateway.localEmbedding). */
export interface LocalEmbeddingService {
  status(): Promise<LocalEmbeddingStatus>;
  download(): Promise<LocalEmbeddingStatus>;
  /** Applies Settings.embeddings: starts a missing model's download when allowed, aborts a running one when not. */
  apply(): Promise<void>;
}

export type ServerChannelGateway = ChannelGateway & {
  /** clientKey: per-client attempt limit inside the gateway (the remote address); ServiceError 429 when exceeded. */
  redeemPairingCode(code: string, device: Omit<Device, "id" | "pairedAt" | "revoked">, opts?: { clientKey?: string }): { device: DeviceView; token: string } | undefined;
  /** GET /hello: proves this engine paired `deviceId` (see Hello in the contracts). */
  helloProof(deviceId: string, nonce: string): string | undefined;
};

/** The contract Notifier plus the dashboard's test notification (the gateway's notifier has it). */
export type ServerNotifier = Notifier & { testPush?(): Promise<PushTestResult["results"]> };

/**
 * Every service the HTTP server talks to: the contract interfaces of the packages (wired in wire.ts, or the
 * in-memory demo backend in dev-fakes.ts) plus the settings store this package owns. Only `bus` is mandatory for
 * createApp: a route whose service is missing answers 503, so tests and partial setups still serve the rest.
 */
export interface Services {
  bus: EventBus;
  settings: SettingsStore;
  models: ModelGateway;
  runtime: AgentRuntime;
  orchestrator: Orchestrator;
  registry: AgentRegistry;
  threads: ThreadStore;
  council: DecisionCouncil;
  ledger: ChangeLedger;
  memory: MemoryService;
  skills: SkillService;
  knowledge: KnowledgeService;
  scheduler: Scheduler;
  approvals: ServerApprovalService;
  vault: ServerVault;
  audit: AuditLog;
  budget: BudgetService;
  computer: ComputerService;
  mcp: McpHub;
  gateway: ServerChannelGateway;
  notifier: ServerNotifier;
  toolGate: ServerToolGate;
  /** Absent when the ModelGateway has no local embedder (evals pass scripted models). */
  embeddings?: LocalEmbeddingService;
}

export type ServiceName = keyof Services;

/** What createApp accepts: the bus plus whatever is wired. */
export type AvailableServices = Pick<Services, "bus"> & Partial<Omit<Services, "bus">>;

/** Dashboard settings, persisted by the server (settings-store.ts). */
export interface SettingsStore {
  get(): Settings;
  save(s: Settings): Settings;
}
