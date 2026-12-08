/**
 * Service interfaces between packages. Each package implements one of these; apps/server is the
 * composition root that wires real implementations together. Packages depend on these
 * interfaces, never on each other's internals, so they can be built and tested in parallel with fakes.
 */
import type { AgentDefinition, AgentStatus, Team } from "./agent.ts";
import type { Evidence, Usage } from "./common.ts";
import type { ChangeProposal, ChangeRecord } from "./change.ts";
import type { InboundMessage, OutboundMessage, ChannelKind, Device, Message, Thread } from "./channel.ts";
import type { ComputerSession, Login } from "./computer.ts";
import type { Critique, Decision, Proposal } from "./decision.ts";
import type { NewEvent, TeamBotEvent, TeamBotEventType } from "./events.ts";
import type { Goal, KpiReading } from "./goal.ts";
import type { KnowledgeItem, LearningProposal, Watcher } from "./knowledge.ts";
import type { MemoryHit, MemoryItem, MemoryJournalEntry, MemorySearch } from "./memory.ts";
import type { ModelRef, ModelRole, ProviderStatus } from "./provider.ts";
import type { Job, Routine } from "./routine.ts";
import type { SkillFeedback, SkillMeta, SkillOffer, SkillScanReport, SkillStats } from "./skills.ts";
import type { Assignment, Run, Task } from "./task.ts";
import type { Approval, ToolCall, ToolDescriptor, ToolResult, AuditEntry } from "./tools.ts";

// ── Events ────────────────────────────────────────────────────────────────────────────────
export interface EventBus {
  publish<T extends TeamBotEventType>(event: NewEvent<T>): TeamBotEvent;
  subscribe(handler: (e: TeamBotEvent) => void, filter?: (e: TeamBotEvent) => boolean): () => void;
  since(seq: number, limit?: number): TeamBotEvent[];
  lastSeq(): number;
}

// ── Models (packages/providers) ───────────────────────────────────────────────────────────
export type ChatPart =
  | { type: "text"; text: string }
  | { type: "image"; path: string; mime: string }
  | { type: "tool-call"; callId: string; toolId: string; input: Record<string, unknown> }
  | { type: "tool-result"; callId: string; toolId: string; output: unknown; isError?: boolean };

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  parts: ChatPart[];
}

export interface ToolSpec {
  id: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface GenerateRequest {
  /** Either a role (routing picks the model) or an explicit model. */
  role?: ModelRole;
  model?: ModelRef;
  system?: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  /** Ask for JSON matching this JSON Schema. */
  responseSchema?: Record<string, unknown>;
  maxOutputTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  /** For budget accounting. */
  agentId?: string;
  runId?: string;
}

export type GenerateChunk =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool-call"; callId: string; toolId: string; input: Record<string, unknown> }
  | { type: "finish"; reason: "stop" | "tool-calls" | "length" | "error"; usage: Usage; model: ModelRef };

export interface ModelGateway {
  stream(req: GenerateRequest): AsyncIterable<GenerateChunk>;
  /** Convenience: full text (or parsed JSON when responseSchema is set). */
  generate(req: GenerateRequest): Promise<{ text: string; json?: unknown; usage: Usage; model: ModelRef }>;
  embed(texts: string[]): Promise<number[][]>;
  /** Model picked for a role, after fallbacks and availability. */
  resolve(role: ModelRole): Promise<ModelRef>;
  status(): Promise<ProviderStatus[]>;
}

// ── Agent runtime (packages/engine) ───────────────────────────────────────────────────────
export interface RunRequest {
  agent: AgentDefinition;
  input: string;
  task?: Task;
  threadId?: string;
  /** Extra system context (memory recall, skill bodies, task contract) assembled by the caller. */
  context?: string[];
  signal?: AbortSignal;
}

export interface AgentRuntime {
  /** Runs one agent turn loop (model <-> tools through the ToolGate) until it stops. Emits run.* events. */
  run(req: RunRequest): Promise<Run>;
  /** Inject a message into a running turn (steer). */
  steer(runId: string, text: string): Promise<void>;
  stop(runId: string): Promise<void>;
}

// ── External agent drivers (packages/drivers) ─────────────────────────────────────────────
/**
 * Runs a turn on an agent CLI that has its own loop (Claude Code, Codex, any ACP agent) with the
 * user's own subscription login. TeamBot's tools reach it through the MCP server from McpHub; its own
 * permission requests are routed to onPermission (-> ToolGate policy / ApprovalService).
 */
export type DriverEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "tool-call"; callId: string; toolId: string; input: Record<string, unknown> }
  | { type: "tool-result"; callId: string; output: unknown; isError?: boolean }
  | { type: "plan"; items: { title: string; done: boolean }[] }
  | { type: "usage"; usage: Usage };

export interface DriverRunRequest {
  agent: AgentDefinition;
  input: string;
  system: string;
  cwd: string;
  mcpServers: McpServerConfig[];
  /** Resume the CLI's own session (prompt cache, history). */
  resumeSessionId?: string;
  model?: string;
  signal?: AbortSignal;
  onEvent: (e: DriverEvent) => void;
  onPermission: (req: { toolId: string; input: Record<string, unknown>; description: string }) => Promise<boolean>;
}

export interface ExternalAgentDriver {
  /** "cli:claude-code", "cli:codex", "acp:<command>" */
  id: string;
  label: string;
  available(): Promise<{ ok: boolean; detail?: string; loggedIn?: boolean }>;
  run(req: DriverRunRequest): Promise<{ sessionId?: string; usage: Usage; finish: "stop" | "error" | "stopped" | "limit"; error?: string }>;
  steer?(sessionId: string, text: string): Promise<void>;
  /** Subscription usage windows (5-hour, weekly…) when the CLI exposes them. */
  usageWindows?(): Promise<ProviderStatus["usageWindows"]>;
}

// ── Orchestration (packages/orchestrator) ─────────────────────────────────────────────────
export interface Orchestrator {
  submit(assignment: Assignment, from: "user" | string): Promise<Task>;
  getTask(id: string): Task | undefined;
  listTasks(filter?: { agentId?: string; status?: Task["status"][]; goalId?: string }): Task[];
  cancel(taskId: string): Promise<void>;
  pause(taskId: string): Promise<void>;
  resume(taskId: string): Promise<void>;
  /** Chat with an agent (default: chief of staff). Returns the run; text streams as events. */
  chat(input: { text: string; agentId?: string; threadId?: string; channel?: ChannelKind }): Promise<{ run: Run; threadId: string }>;
  goals: GoalService;
}

export interface GoalService {
  list(): Goal[];
  get(id: string): Goal | undefined;
  upsert(goal: Goal): Goal;
  recordReading(r: KpiReading): void;
  readings(goalId: string, kpiId?: string): KpiReading[];
}

export interface DecisionCouncil {
  /** Must be called for decisions touching money, reputation, strategy or anything public. */
  deliberate(p: Omit<Proposal, "id" | "createdAt">): Promise<{ proposal: Proposal; critique: Critique; decision: Decision }>;
  list(filter?: { status?: Decision["status"] }): Decision[];
}

/** "Slim, niet druk": change ledger with evidence requirement, cooldowns, measurement and rollback. */
export interface ChangeLedger {
  /** Rejects (status "rejected" + reason) without evidence, during cooldown, or when doing nothing is better. */
  propose(agentId: string, p: ChangeProposal, taskId?: string): Promise<ChangeRecord>;
  markApplied(id: string, baseline?: number): ChangeRecord;
  /** Called by a routine at measureAt: keep, revert (via rollbackPlan task) and store the lesson. */
  evaluate(id: string, result: number | undefined): Promise<ChangeRecord>;
  list(filter?: { resource?: string; status?: ChangeRecord["status"][] }): ChangeRecord[];
}

// ── Registry of agents/teams (packages/orchestrator owns the store) ──────────────────────
export interface AgentRegistry {
  list(): AgentDefinition[];
  get(idOrSlug: string): AgentDefinition | undefined;
  upsert(a: AgentDefinition): AgentDefinition;
  remove(id: string): void;
  chiefOfStaff(): AgentDefinition | undefined;
  teams(): Team[];
  upsertTeam(t: Team): Team;
  status(id: string): AgentStatus;
}

// ── Memory (packages/memory) ──────────────────────────────────────────────────────────────
export interface MemoryService {
  write(item: Omit<MemoryItem, "id" | "createdAt" | "updatedAt"> & { id?: string }, actor: string): MemoryItem;
  supersede(oldId: string, next: Omit<MemoryItem, "id" | "createdAt" | "updatedAt">, actor: string): MemoryItem;
  get(id: string): MemoryItem | undefined;
  search(q: MemorySearch): Promise<MemoryHit[]>;
  /** Snapshot (profile + core) + per-turn recall, within a token budget, ready to put in the prompt. */
  contextFor(agent: AgentDefinition, query: string, maxTokens?: number): Promise<string[]>;
  /** Extract candidate facts from a finished turn (cheap/local model), dedupe, contradiction-check, store. */
  captureFromTurn(agent: AgentDefinition, transcript: ChatMessage[], runId: string): Promise<MemoryItem[]>;
  journal(limit?: number): MemoryJournalEntry[];
  undo(journalId: string, actor: string): void;
  forget(id: string, actor: string): void;
  /** Nightly maintenance: merge, promote, re-check stale facts, resolve contradictions, episodes -> lessons. */
  dream(): Promise<{ merged: number; promoted: number; expired: number; lessons: number }>;
}

// ── Skills (packages/skills) ──────────────────────────────────────────────────────────────
export interface SkillService {
  list(): SkillMeta[];
  get(id: string): SkillMeta | undefined;
  /** Required skills for the task type + the agent's fixed set + top-3 by multilingual embedding search. */
  offer(agent: AgentDefinition, task: { type: string; text: string }): Promise<SkillOffer>;
  /** Returns the SKILL.md body (and lists references/). Records a load in the run trace. */
  load(skillId: string, runId: string): Promise<{ body: string; references: string[]; version: string }>;
  /** Engine check before a task starts: missing required skills block the start. */
  assertRequiredLoaded(taskType: string, runId: string): { ok: true } | { ok: false; missing: string[] };
  feedback(f: Omit<SkillFeedback, "id" | "at">): SkillFeedback;
  stats(skillId?: string): SkillStats[];
  install(source: { kind: "github" | "url" | "file"; ref: string }): Promise<{ meta?: SkillMeta; scan: SkillScanReport }>;
  /** New version runs as shadow; promoted when tests/results are equal or better, rolled back on regression. */
  proposeVersion(skillId: string, newBody: string, rationale: string): Promise<SkillMeta>;
  curate(): Promise<{ merged: number; archived: number; proposals: number }>;
}

// ── Knowledge & learning (packages/knowledge) ─────────────────────────────────────────────
export interface KnowledgeService {
  watchers(): Watcher[];
  upsertWatcher(w: Watcher): Watcher;
  runWatcher(id: string): Promise<KnowledgeItem[]>;
  search(query: string, agentId?: string, limit?: number): Promise<KnowledgeItem[]>;
  /** User forwards a link/repo/tool/skill: evaluate honestly whether it adds anything. */
  evaluateForwarded(url: string, agentId: string): Promise<{ verdict: "useful" | "not-useful" | "unsure"; reasoning: string; proposals: LearningProposal[] }>;
  /** Post-task reflection -> learning proposals. Must be allowed to produce nothing. */
  reflect(run: Run, transcript: ChatMessage[]): Promise<LearningProposal[]>;
  proposals(status?: LearningProposal["status"]): LearningProposal[];
}

// ── Automation (packages/automation) ──────────────────────────────────────────────────────
export type JobHandler = (job: Job, ctl: { heartbeat(): void; signal: AbortSignal; wait(on: string): never }) => Promise<unknown>;

export interface Scheduler {
  registerHandler(kind: string, handler: JobHandler): void;
  enqueue(queue: string, kind: string, payload: Record<string, unknown>, opts?: { runAt?: string; maxAttempts?: number }): Job;
  /** Resume jobs parked on wait(on). */
  signal(on: string, data?: Record<string, unknown>): number;
  routines(): Routine[];
  upsertRoutine(r: Routine): Routine;
  removeRoutine(id: string): void;
  /** Upcoming runs for the calendar view. */
  calendar(fromIso: string, toIso: string): { routineId: string; at: string }[];
  start(): void;
  stop(): Promise<void>;
}

// ── Security (packages/security) ──────────────────────────────────────────────────────────
export interface ToolContext {
  agent: AgentDefinition;
  runId: string;
  taskId?: string;
  signal?: AbortSignal;
  /** Injected by the gate from the vault for tools with requiresLogin; never shown to the model. */
  credentials?: Record<string, string>;
}

export type ToolHandler = (input: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;

export interface ToolGate {
  register(tool: ToolDescriptor, handler: ToolHandler): void;
  unregister(toolId: string): void;
  /** Tools this agent may see (access list + login availability + deferral). */
  toolsFor(agent: AgentDefinition): ToolDescriptor[];
  /** Enforces policy (never wins), Rule of Two, budgets, change-proposal requirement, approvals and audit. */
  call(call: ToolCall, ctx: Omit<ToolContext, "credentials">): Promise<ToolResult>;
}

export interface ApprovalService {
  request(a: Omit<Approval, "id" | "status" | "createdAt">): Approval;
  decide(id: string, approve: boolean, scope: Approval["scope"], via: NonNullable<Approval["decidedVia"]>): Approval;
  pending(): Approval[];
  /** Resolves when decided (durable: survives restarts through the job queue). */
  waitFor(id: string, signal?: AbortSignal): Promise<Approval>;
}

export interface Vault {
  logins(): Login[];
  upsertLogin(l: Login): Login;
  /** Secrets are only readable by the gate/computer packages, never exposed via API or to models. */
  setSecret(loginId: string, secret: Record<string, string>): Promise<void>;
  getSecret(loginId: string): Promise<Record<string, string> | undefined>;
  removeLogin(id: string): Promise<void>;
}

export interface AuditLog {
  append(actor: string, action: string, subject?: string, data?: Record<string, unknown>): AuditEntry;
  verify(): { ok: true } | { ok: false; brokenAt: number };
  list(fromSeq?: number, limit?: number): AuditEntry[];
}

export interface BudgetService {
  record(agentId: string, usage: Usage, runId?: string): void;
  /** Returns false when a limit is reached; callers pause instead of continuing silently. */
  allow(agentId: string, estimateUsd?: number): boolean;
  spent(scope: { agentId?: string; teamId?: string; period: "day" | "month" }): number;
}

// ── Computer & browser (packages/computer) ────────────────────────────────────────────────
export interface ComputerService {
  /** Start or wake the agent's own computer. */
  acquire(agentId: string): Promise<ComputerSession>;
  release(agentId: string): Promise<void>;
  sessions(): ComputerSession[];
  /** Put stored browser sessions for permitted logins into the agent's browser. */
  applyLogins(agentId: string): Promise<{ applied: string[]; missing: string[] }>;
  /** Opens the login station so the user logs in once; the session is stored in the vault. */
  startLoginStation(loginId: string): Promise<{ viewUrl: string }>;
  /** Tools this package contributes (browser_*, computer_*, shell in the agent's sandbox). */
  tools(): { descriptor: ToolDescriptor; handler: ToolHandler }[];
}

// ── MCP (packages/mcp) ────────────────────────────────────────────────────────────────────
export interface McpServerConfig {
  id: string;
  label: string;
  transport: { kind: "stdio"; command: string; args?: string[]; env?: Record<string, string> } | { kind: "http"; url: string; headers?: Record<string, string> };
  enabled: boolean;
}

export interface McpHub {
  servers(): McpServerConfig[];
  upsert(cfg: McpServerConfig): Promise<void>;
  remove(id: string): Promise<void>;
  /** Connects and registers each server's tools into the ToolGate as "mcp:<server>:<tool>". */
  connectAll(gate: ToolGate): Promise<void>;
  /** Exposes TeamBot's own tools as an MCP server (stdio + HTTP) for ACP/CLI agents. */
  serveTeamBotTools(gate: ToolGate): Promise<{ stdioCommand: string[]; httpUrl: string }>;
}

// ── Channels & phone (packages/gateway) ───────────────────────────────────────────────────
export interface ChannelAdapter {
  kind: ChannelKind;
  start(onInbound: (m: InboundMessage) => void): Promise<void>;
  stop(): Promise<void>;
  send(m: OutboundMessage): Promise<void>;
}

export interface ChannelGateway {
  adapters(): ChannelKind[];
  send(m: OutboundMessage): Promise<void>;
  /** Short-lived pairing code for unknown senders and phones (QR + 8 chars, 5 min, single use). */
  createPairingCode(purpose: "device" | "channel-sender"): { code: string; expiresAt: string; qrPayload: string };
  redeemPairingCode(code: string, device: Omit<Device, "id" | "pairedAt" | "revoked">): { device: Device; token: string } | undefined;
  devices(): Device[];
  revokeDevice(id: string): void;
  verifyDeviceToken(token: string): Device | undefined;
  start(): Promise<void>;
  stop(): Promise<void>;
}

/** Quiet unless useful: pushes only needs-you / important-change; the rest goes into the daily summary. */
export interface Notifier {
  notify(n: { title: string; body: string; priority: "low" | "normal" | "high" | "urgent"; reason: "needs-you" | "important-change" | "summary" | "info"; link?: string }): void;
}

// ── Conversation store (packages/orchestrator) ────────────────────────────────────────────
export interface ThreadStore {
  threads(agentId?: string): Thread[];
  messages(threadId: string, limit?: number): Message[];
  append(m: Omit<Message, "id" | "at">): Message;
  create(agentId: string, title: string, channel?: ChannelKind): Thread;
}

export type { Evidence };
