import type {
  AgentDefinition,
  AgentRuntime,
  ApprovalService,
  Assignment,
  BudgetService,
  ChangeLedger,
  ChatMessage,
  EventBus,
  Evidence,
  ExternalAgentDriver,
  KnowledgeService,
  McpHub,
  MemoryService,
  ModelGateway,
  Run,
  RunRequest,
  SkillService,
  Task,
  TaskOutcome,
  ThreadStore,
  ToolGate,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";

/**
 * CONTRACT-PROPOSAL: add `report` to Run (contracts/src/task.ts), so the orchestrator gets the
 * outcome of a run without parsing text. Until then the engine returns it next to the Run and
 * keeps it in its own table (runtime.get(runId)).
 */
export interface TaskReport {
  outcome: TaskOutcome;
  summary: string;
  evidence: Evidence[];
  followUps: { title: string; at?: string }[];
  /** Set when the run stopped to ask the user a question. */
  question?: { text: string; options: string[] };
  /** "agent" = reported through task_report; "engine" = escalation by the engine. */
  by: "agent" | "engine";
  /** Machine-readable reason for engine escalations (UI localises from this). */
  reason?: "loop-detected" | "max-steps" | "asked-user";
}

export type EngineRun = Run & { report?: TaskReport };

/** CONTRACT-PROPOSAL: RunRequest.runId, so callers (orchestrator.chat) know the id before the run ends. */
export type EngineRunRequest = RunRequest & { runId?: string };

/** Hands work to a colleague. Injected by the composition root (the orchestrator) to avoid a package cycle. */
export interface DelegateRequest {
  from: AgentDefinition;
  runId: string;
  parentTaskId?: string;
  /** Agent id or slug of the colleague. */
  to: string;
  assignment: Assignment;
  /** Wait for the colleague's result (true) or only hand it over (false). */
  wait: boolean;
  signal?: AbortSignal;
}
export interface DelegateResult {
  taskId: string;
  status: Task["status"];
  result?: Task["result"];
}
export type DelegateFn = (req: DelegateRequest) => Promise<DelegateResult>;

/** Delivers a question to the user and waits for the answer; undefined = no answer in time. */
export interface AskUserRequest {
  agent: AgentDefinition;
  runId: string;
  taskId?: string;
  threadId?: string;
  question: string;
  options: string[];
  signal?: AbortSignal;
}
export type AskUserFn = (req: AskUserRequest) => Promise<string | undefined>;

/**
 * CONTRACT-PROPOSAL: SkillService has no way to record run outcomes per loaded skill
 * (SkillStats.runsSucceeded/runsFailed). When the implementation offers this method the engine calls it.
 */
export interface SkillOutcomeRecorder {
  recordOutcome?(input: { runId: string; agentId: string; skills: { skillId: string; version: string }[]; outcome: TaskOutcome | "stopped" }): void | Promise<void>;
}

export interface EngineLimits {
  /** Model calls per run before the engine stops and escalates. */
  maxSteps: number;
  /** The same tool call with the same input and the same result this many times = loop. */
  loopRepeatLimit: number;
  /** The same tool call with the same input this many times (any result) = loop. */
  loopSameInputLimit: number;
  /** Tool outputs longer than this (JSON characters) are truncated for the model. */
  maxToolResultChars: number;
  /** Token budget handed to MemoryService.contextFor. */
  memoryContextTokens: number;
  /** Character budget of the deferred-tool listing in the tool_search description. */
  toolListingMaxChars: number;
  /** Thread messages loaded as history when a threadId is given and a ThreadStore is wired. */
  historyMessages: number;
  /** Memory capture, reflection and skill outcomes after a run: in the background, awaited, or off. */
  afterRun: "background" | "await" | "off";
}

export const DEFAULT_LIMITS: EngineLimits = {
  maxSteps: 40,
  loopRepeatLimit: 3,
  loopSameInputLimit: 6,
  maxToolResultChars: 40_000,
  memoryContextTokens: 1500,
  toolListingMaxChars: 4000,
  historyMessages: 20,
  afterRun: "background",
};

export interface EngineDeps {
  bus: EventBus;
  db: Db;
  models: ModelGateway;
  tools: ToolGate;
  skills?: SkillService & SkillOutcomeRecorder;
  memory?: MemoryService;
  knowledge?: KnowledgeService;
  budget?: BudgetService;
  changes?: ChangeLedger;
  approvals?: ApprovalService;
  threads?: ThreadStore;
  /** External agent CLIs (cli:claude-code, cli:codex, acp:<command>). */
  drivers?: ExternalAgentDriver[];
  /** Serves TeamBot's tools to external CLIs over MCP. */
  mcp?: McpHub;
  delegate?: DelegateFn;
  askUser?: AskUserFn;
  /** Folder with the engine prompts (default: <repo>/prompts/engine). */
  promptsDir?: string;
  /** Working folder for external CLIs (default: <TEAMBOT_HOME>/agents/<slug>/work). */
  workdirFor?: (agent: AgentDefinition) => string;
  limits?: Partial<EngineLimits>;
  /**
   * Record model usage in the BudgetService from the engine. Off by default: GenerateRequest carries
   * agentId/runId so the ModelGateway does the accounting. Usage of external CLIs is always recorded here.
   */
  recordModelUsage?: boolean;
}

export interface EngineRuntime extends AgentRuntime {
  run(req: EngineRunRequest): Promise<EngineRun>;
  /** Starts a run and returns its id at once; `done` resolves when it ends. */
  start(req: EngineRunRequest): { runId: string; done: Promise<EngineRun> };
  get(runId: string): EngineRun | undefined;
  list(filter?: { agentId?: string; taskId?: string; status?: Run["status"][] }): Run[];
  /** Conversation of a run (user, assistant and tool messages; no system prompt). */
  transcript(runId: string): ChatMessage[];
  /** Ids of runs currently executing. */
  active(): string[];
  /** Resolves when background after-run work (memory capture, reflection) has finished. */
  settled(): Promise<void>;
  /** Unregisters the engine's core tools from the ToolGate. */
  dispose(): void;
}
