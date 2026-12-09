import type {
  AgentDefinition,
  AgentRuntime,
  ApprovalService,
  BudgetService,
  ChatMessage,
  Clock,
  EventBus,
  ExternalAgentDriver,
  KnowledgeService,
  Locale,
  McpHub,
  MemoryService,
  ModelGateway,
  Run,
  RunStatus,
  SkillService,
  ThreadStore,
  ToolGate,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";

export interface EngineLimits {
  /** Model calls (or CLI turns) per run before the engine stops it (report "stuck", reason "max-steps"). */
  maxSteps: number;
  /** The same tool call with the same input and the same result this many times = loop. */
  loopRepeatLimit: number;
  /** The same tool call with the same input this many times (any result) = loop; that call is not run. */
  loopSameInputLimit: number;
  /** Tool outputs longer than this (JSON characters) are truncated for the model, events and the transcript. */
  maxToolResultChars: number;
  /**
   * Character budget of the messages sent to the model per step (history + transcript). Above it, old tool
   * outputs are elided first, then long old texts are shortened, then the oldest history is dropped.
   */
  maxContextChars: number;
  /** Tool messages at the end of the conversation that compaction never touches. */
  keepRecentToolResults: number;
  /** Consecutive read-only tool calls of one step that run at the same time (1 = one after another). */
  parallelToolCalls: number;
  /** Token budget handed to MemoryService.contextFor. */
  memoryContextTokens: number;
  /** Character budget of the deferred-tool listing in the tool_search description. */
  toolListingMaxChars: number;
  /** Thread messages loaded as history when a threadId is given and a ThreadStore is wired. */
  historyMessages: number;
  /** Time limit for driver.available() and driver.usageWindows(); a driver that does not answer counts as unavailable. */
  driverCheckTimeoutMs: number;
  /** Time limit for McpHub.issueRunAccess; the run fails with a clear error when it passes. */
  mcpAccessTimeoutMs: number;
  /** A subscription window used at or above this fraction counts as exhausted (the CLI is not started). */
  usageWindowMax: number;
  /** Memory capture, reflection and skill outcomes after a run: in the background, awaited, or off. */
  afterRun: "background" | "await" | "off";
}

export const DEFAULT_LIMITS: EngineLimits = {
  maxSteps: 40,
  loopRepeatLimit: 3,
  loopSameInputLimit: 6,
  maxToolResultChars: 40_000,
  maxContextChars: 400_000,
  keepRecentToolResults: 3,
  parallelToolCalls: 4,
  memoryContextTokens: 1500,
  toolListingMaxChars: 4000,
  historyMessages: 20,
  driverCheckTimeoutMs: 10_000,
  mcpAccessTimeoutMs: 15_000,
  usageWindowMax: 1,
  afterRun: "background",
};

export interface EngineDeps {
  bus: EventBus;
  db: Db;
  models: ModelGateway;
  tools: ToolGate;
  skills?: SkillService;
  memory?: MemoryService;
  knowledge?: KnowledgeService;
  /** allow() before each model call or CLI turn; records CLI driver usage (the ModelGateway books native calls). */
  budget?: BudgetService;
  approvals?: ApprovalService;
  threads?: ThreadStore;
  /** External agent CLIs (cli:claude-code, cli:codex, acp:<command>). */
  drivers?: ExternalAgentDriver[];
  /** Per-run access to TeamBot's own MCP server for external CLIs. */
  mcp?: McpHub;
  /** Folder with the engine prompts (default: <repo>/prompts/engine). */
  promptsDir?: string;
  /** Working folder for external CLIs (default: <TEAMBOT_HOME>/agents/<slug>/work). */
  workdirFor?: (agent: AgentDefinition) => string;
  limits?: Partial<EngineLimits>;
  /**
   * Settings.locale, read when the text is written: the language of the approval cards for CLI tools (the person reads
   * them; CONTRACT-DECISIONS section 16). Default "nl".
   */
  locale?: () => Locale;
  now?: Clock;
}

/** AgentRuntime plus what only the composition root, the server and tests call. */
export interface EngineRuntime extends AgentRuntime {
  list(filter?: { agentId?: string; taskId?: string; status?: RunStatus[]; limit?: number }): Run[];
  /** Conversation of a run (user, assistant and tool messages; no system prompt). */
  transcript(runId: string): ChatMessage[];
  /** Ids of runs currently executing. */
  active(): string[];
  /** Resolves when background after-run work (memory capture, reflection) has finished. */
  settled(): Promise<void>;
  /**
   * Called once by the composition root before anything starts: persisted runs still "running" or
   * "waiting-approval" (the process ended under them) become "failed" with report reason "interrupted".
   */
  recover(): Run[];
  /** Stops active runs, waits for them to end, unregisters the engine's tools and waits for after-run work. */
  close(): Promise<void>;
}
