import type {
  AgentDefinition,
  AgentRegistry,
  AgentRuntime,
  ApprovalService,
  AuditLog,
  BudgetService,
  ChangeLedger,
  ChannelGateway,
  ComputerService,
  Critique,
  Decision,
  DecisionCouncil,
  EventBus,
  KnowledgeService,
  LearningProposal,
  McpHub,
  MemoryService,
  ModelGateway,
  Notifier,
  Orchestrator,
  Proposal,
  Run,
  Scheduler,
  Settings,
  SkillMeta,
  SkillService,
  TeamBotEvent,
  ThreadStore,
  ToolGate,
  Vault,
} from "@teambot/contracts";

/**
 * Every service the HTTP server talks to. The real implementations come from the packages listed in
 * wire.ts; dev-fakes.ts provides in-memory ones. Only `bus` is mandatory for createApp: routes whose
 * service is missing answer 503 so the engine can be brought up piece by piece during integration.
 */
export interface Services {
  bus: EventBus;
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
  approvals: ApprovalService;
  vault: Vault;
  audit: AuditLog;
  budget: BudgetService;
  computer: ComputerService;
  mcp: McpHub;
  gateway: ChannelGateway;
  notifier: Notifier;
  toolGate: ToolGate;

  /** Server-owned helpers (implemented in this package). */
  events: EventIndex;
  settings: SettingsStore;
  templates: TemplateCatalog;
  drafter: AgentDrafter;

  /** Optional extensions the contract does not have yet; routes answer 501 without them. */
  skillAdmin: SkillAdmin;
  learningAdmin: LearningAdmin;
  decisionRecords: DecisionRecords;
}

export type ServiceName = keyof Services;

/** What createApp accepts: the bus plus whatever is wired so far. */
export type AvailableServices = Pick<Services, "bus"> & Partial<Omit<Services, "bus">>;

// CONTRACT-PROPOSAL: run and decision lookups on the durable event log (EventLog has forRun only).
// GET /runs/:id, GET /tasks/:id (runs), GET /decisions (proposal + critique) and the kill switch need them.
export interface EventIndex {
  run(runId: string): Run | undefined;
  runEvents(runId: string, limit?: number): TeamBotEvent[];
  runsForTask(taskId: string): Run[];
  /** Runs with a run.started but no run.finished event. */
  activeRuns(): Run[];
  proposal(proposalId: string): Proposal | undefined;
  critique(proposalId: string): Critique | undefined;
}

// CONTRACT-PROPOSAL: DecisionCouncil.records() returning the full decision record, so the server does
// not have to rebuild it from events.
export interface DecisionRecords {
  records(filter?: { status?: Decision["status"] }): { decision: Decision; proposal: Proposal; critique: Critique }[];
}

// CONTRACT-PROPOSAL: SkillService has no way to change a skill's status or pin it (POST /skills/:id/:action).
export type SkillAction = "enable" | "disable" | "archive" | "pin" | "unpin" | "promote" | "rollback";
export interface SkillAdmin {
  act(skillId: string, action: SkillAction): Promise<SkillMeta>;
  /** SKILL.md body without recording a load in a run trace (GET /skills/:id is a view, not a use). */
  body(skillId: string): Promise<string>;
}

// CONTRACT-PROPOSAL: KnowledgeService has no way to accept/reject a learning proposal (POST /learning/:id/:action).
export type LearningAction = "approve" | "reject" | "rollback";
export interface LearningAdmin {
  act(proposalId: string, action: LearningAction): Promise<LearningProposal>;
}

/** Dashboard settings, persisted by the server (settings-store.ts). */
export interface SettingsStore {
  get(): Settings;
  save(s: Settings): Settings;
}

/** Agent templates gallery (templates/agents/*.agent.md). */
export interface TemplateCatalog {
  list(): { slug: string; name: string; description: string }[];
}

/** "Describe what it should do" -> a draft agent definition to review (not saved). */
export interface AgentDrafter {
  draft(description: string): Promise<AgentDefinition>;
}
