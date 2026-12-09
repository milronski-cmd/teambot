/**
 * Service interfaces between packages. Each package implements one of these; apps/server is the
 * composition root that wires real implementations together. Packages depend on these
 * interfaces, never on each other's internals, so they can be built and tested in parallel with fakes.
 *
 * Conventions for every service (details in docs/CONTRACT-DECISIONS.md):
 *  - Factories take ONE deps object; time comes from `now?: Clock` (common.ts), never from Date directly.
 *  - Expected failures throw ServiceError (or any error with a 4xx `status` and string `code`).
 *  - Methods that only the composition root calls (start/stop/close/sweep/refresh) live on the package's own
 *    extended type; this file holds what other packages and the HTTP API call.
 *  - Cycles between services are broken in the composition root with forwarding objects; no service calls a
 *    forwarded dependency before start.
 */
import type { AgentDefinition, AgentStatus, Team } from "./agent.ts";
import type { Clock, Evidence, Usage } from "./common.ts";
import type { ChangeLedgerStats, ChangeProposal, ChangeRecord } from "./change.ts";
import type { InboundMessage, OutboundMessage, ChannelKind, ChannelSender, ChannelSettings, ChannelStatus, Device, DeviceView, Message, SenderRole, Thread } from "./channel.ts";
import type { ComputerSession, Frame, HostControl, Login } from "./computer.ts";
import type { Decision, DecisionRecord, Proposal } from "./decision.ts";
import type { NewEvent, TeamBotEvent, TeamBotEventType } from "./events.ts";
import type { Goal, KpiReading } from "./goal.ts";
import type { KnowledgeItem, LearningAction, LearningProposal, Watcher } from "./knowledge.ts";
import type { McpServerConfig, McpServerStatus } from "./mcp.ts";
import type { DreamResult, MemoryDraft, MemoryHit, MemoryItem, MemoryJournalEntry, MemorySearch } from "./memory.ts";
import type { EmbedKind, ModelChoice, ModelRef, ModelRole, ProviderStatus } from "./provider.ts";
import type { Job, Routine } from "./routine.ts";
import type { CreateSkillInput, SkillAction, SkillFeedback, SkillMeta, SkillOffer, SkillScanReport, SkillStats } from "./skills.ts";
import type { Presence, Where } from "./system.ts";
import type { Assignment, Run, RunOutcome, RunStatus, Task, TaskStepRecord } from "./task.ts";
import type { Approval, ApprovalScope, AuditEntry, RecordedCall, ToolCall, ToolDescriptor, ToolEntry, ToolRegistration, ToolResult } from "./tools.ts";
import type { z } from "zod";

export type { Clock };

// ── Events ────────────────────────────────────────────────────────────────────────────────
export interface EventBus {
  publish<T extends TeamBotEventType>(event: NewEvent<T>): TeamBotEvent;
  subscribe(handler: (e: TeamBotEvent) => void, filter?: (e: TeamBotEvent) => boolean): () => void;
  since(seq: number, limit?: number): TeamBotEvent[];
  /** Persisted events of one run, in order (the run trace). */
  forRun(runId: string): TeamBotEvent[];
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
  /**
   * Who wrote a "user" message: a person actor (isPersonActor), "agent:<id>" for a task brief another agent wrote, or
   * "system:<name>" for text TeamBot wrote (its own reminders, a routine's assignment). Missing means the person. Model
   * calls ignore it; memory capture keeps facts about the user and corrections to what the person wrote.
   */
  author?: string;
}

export interface ToolSpec {
  id: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface GenerateRequest {
  /**
   * Which model: `choice` (an agent's own ModelChoice with fallback chain and pause flag) wins over `model`
   * (one ref, no fallback), which wins over `role` (routing picks). "role:<role>" refs inside a choice are resolved.
   */
  choice?: ModelChoice;
  model?: ModelRef;
  role?: ModelRole;
  system?: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  /** Ask for JSON matching this JSON Schema. */
  responseSchema?: Record<string, unknown>;
  maxOutputTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  /** With agentId set the gateway checks BudgetService.allow before and calls BudgetService.record after the call. */
  agentId?: string;
  runId?: string;
  taskId?: string;
}

export type GenerateChunk =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  /** invalid: the model sent arguments that are not valid JSON (input is then {}); answer with an error, do not run the tool. */
  | { type: "tool-call"; callId: string; toolId: string; input: Record<string, unknown>; invalid?: boolean }
  | { type: "finish"; reason: "stop" | "tool-calls" | "length" | "error"; usage: Usage; model: ModelRef };

/** Vectors from one embedding model. Store `model` with them and only compare vectors of the same model. */
export interface Embeddings {
  vectors: number[][];
  model: ModelRef;
}

/** Errors carry a ModelErrorCode `code` (see provider.ts, modelErrorCode). */
export interface ModelGateway {
  stream(req: GenerateRequest): AsyncIterable<GenerateChunk>;
  /** Convenience: full text (or parsed JSON when responseSchema is set). */
  generate(req: GenerateRequest): Promise<{ text: string; json?: unknown; usage: Usage; model: ModelRef }>;
  embed(texts: string[], opts?: { kind?: EmbedKind; signal?: AbortSignal }): Promise<Embeddings>;
  /** Model picked for a role, after fallbacks and availability. May be a "cli:"/"acp:" ref (run through a driver). */
  resolve(role: ModelRole): Promise<ModelRef>;
  /** API and local providers plus every wired driver (kind cli/acp, with usage windows). */
  status(): Promise<ProviderStatus[]>;
}

// ── Agent runtime (packages/engine) ───────────────────────────────────────────────────────
export interface RunRequest {
  agent: AgentDefinition;
  input: string;
  task?: Task;
  threadId?: string;
  /** Extra context (task contract, step outputs) assembled by the caller; memory recall and skills are the engine's. */
  context?: string[];
  signal?: AbortSignal;
}

export interface AgentRuntime {
  /**
   * Starts one agent turn loop (model <-> tools through the ToolGate, or a driver for cli:/acp: agents). The run is
   * persisted and run.started published before start returns; `done` resolves once the run has ended (endedAt set,
   * run.finished published). Task runs always end with a report.
   */
  start(req: RunRequest): { run: Run; done: Promise<Run> };
  /** start(req).done */
  run(req: RunRequest): Promise<Run>;
  /** Inject a message into a running turn (steer). */
  steer(runId: string, text: string): Promise<void>;
  stop(runId: string): Promise<void>;
  /** Persisted runs (also after a restart). */
  get(runId: string): Run | undefined;
  list(filter?: { agentId?: string; taskId?: string; status?: RunStatus[]; limit?: number }): Run[];
}

// ── External agent drivers (packages/drivers) ─────────────────────────────────────────────
/**
 * Runs a turn on an agent CLI that has its own loop (Claude Code, Codex, any ACP agent) with the
 * user's own subscription login. TeamBot's tools reach it only through TeamBot's MCP server (McpHub.issueRunAccess);
 * its own permission requests are routed to onPermission (-> agent policy / ApprovalService in the engine).
 */
export type DriverEvent =
  | { type: "text"; delta: string }
  | { type: "reasoning"; delta: string }
  /** Canonical tool ids: "mcp:<server>:<tool>" for MCP tools, "shell", "edit", … for the CLI's own tools. */
  | { type: "tool-call"; callId: string; toolId: string; input: Record<string, unknown> }
  | { type: "tool-result"; callId: string; output: unknown; isError?: boolean }
  | { type: "plan"; items: { title: string; done: boolean }[] }
  /** Increments; they add up to the usage run() returns. */
  | { type: "usage"; usage: Usage };

export interface DriverRunRequest {
  agent: AgentDefinition;
  input: string;
  /** Stable system prompt; a session keeps the one it started with (prompt cache). */
  system: string;
  /** Per-turn volatile context (memory recall, task contract, date). Drivers put it in the user message, never in system. */
  context?: string[];
  cwd: string;
  /**
   * Only TeamBot's own server (id TEAMBOT_MCP.serverId), possibly twice (http and stdio): the driver mounts exactly
   * one per id, HTTP when the CLI supports it. Drivers pre-approve only that server and drop any other.
   */
  mcpServers: McpServerConfig[];
  /** Resume the CLI's own session (prompt cache, history). One run per session at a time (else ServiceError 409). */
  resumeSessionId?: string;
  /** The CLI's model name or alias (the model part of "cli:<name>/<model>"). */
  model?: string;
  signal?: AbortSignal;
  onEvent: (e: DriverEvent) => void;
  /** Called as soon as the CLI confirms its session id, so a new session can be steered during its first turn. */
  onSession?: (sessionId: string) => void;
  onPermission: (req: { toolId: string; input: Record<string, unknown>; description: string }) => Promise<boolean>;
}

/** One-shot completion through an agent CLI: no tools, no session kept. Side roles (classify, verify, capture) on a subscription. */
export interface DriverGenerateRequest {
  system?: string;
  /** The whole conversation as one prompt (the gateway renders multi-message requests). */
  prompt: string;
  /** The CLI's model name or alias (the model part of "cli:<name>/<model>"); default the CLI's own default. */
  model?: string;
  /** Answer with JSON matching this JSON Schema; the driver returns it parsed as `json` when it can. */
  responseSchema?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface DriverGenerateResult {
  text: string;
  json?: unknown;
  usage: Usage;
  finish: "stop" | "error" | "stopped" | "limit";
  error?: string;
}

export interface ExternalAgentDriver {
  /** "cli:claude-code", "cli:codex", "acp:<command>" */
  id: string;
  label: string;
  available(): Promise<{ ok: boolean; detail?: string; loggedIn?: boolean }>;
  run(req: DriverRunRequest): Promise<{ sessionId?: string; usage: Usage; finish: "stop" | "error" | "stopped" | "limit"; error?: string }>;
  /** One-shot completion without tools; with it the ModelGateway can route plain generate calls to this CLI. */
  generate?(req: DriverGenerateRequest): Promise<DriverGenerateResult>;
  /**
   * A small, cheap model of this CLI (e.g. "haiku"). With generate, the "cheap" role borrows "<id>/<smallModel>" when
   * act or plan run on this CLI and cheap has no model of its own, so a subscription-only setup runs every side role.
   */
  smallModel?: string;
  /** How its usage is paid: "api" when it bills an API key (costUsd is real), else "subscription" (the default). */
  billing?: "api" | "subscription";
  /**
   * TeamBot will not resume this session again (its task turn ended): the CLI's own stored copy of it may go. Only that
   * session's files in the CLI's folder for `cwd` are removed, nothing else.
   */
  forgetSession?(sessionId: string, cwd: string): Promise<void>;
  steer?(sessionId: string, text: string): Promise<void>;
  /** Subscription usage windows (5-hour, weekly…) when the CLI exposes them. */
  usageWindows?(): Promise<ProviderStatus["usageWindows"]>;
  /** Stops warm CLI processes and in-flight children (shutdown). */
  close(): Promise<void>;
}

// ── Orchestration (packages/orchestrator) ─────────────────────────────────────────────────
export interface Orchestrator {
  submit(assignment: Assignment, from: "user" | string): Promise<Task>;
  getTask(id: string): Task | undefined;
  listTasks(filter?: { agentId?: string; status?: Task["status"][]; goalId?: string }): Task[];
  cancel(taskId: string): Promise<void>;
  pause(taskId: string): Promise<void>;
  resume(taskId: string): Promise<void>;
  /** Answer for a task in status waiting-user (ServiceError 409 otherwise); the task continues with a new turn. */
  answer(taskId: string, text: string): Promise<Task>;
  steps(taskId: string): TaskStepRecord[];
  /**
   * Chat with an agent (default: chief of staff). Returns as soon as the run started (text streams as events).
   * A message in a thread whose task waits for the user is that task's answer; the returned run is its new turn.
   */
  chat(input: {
    text: string;
    agentId?: string;
    threadId?: string;
    channel?: ChannelKind;
    attachments?: { name: string; mime?: string; path: string }[];
  }): Promise<{ run: Run; threadId: string }>;
  goals: GoalService;
}

export interface GoalService {
  list(): Goal[];
  get(id: string): Goal | undefined;
  upsert(goal: Goal): Goal;
  /** Also removes the goal's review routine. */
  remove(id: string): void;
  recordReading(r: KpiReading): void;
  readings(goalId: string, kpiId?: string): KpiReading[];
}

/** What deliberate() takes: a proposal without id and createdAt, defaults optional. */
export type ProposalInput = Omit<z.input<typeof Proposal>, "id" | "createdAt">;

export interface DecisionCouncil {
  /** Must be called for decisions touching money, reputation, strategy or anything public (tool council_deliberate). */
  deliberate(p: ProposalInput): Promise<DecisionRecord>;
  list(filter?: { status?: Decision["status"] }): Decision[];
  records(filter?: { status?: Decision["status"][]; limit?: number }): DecisionRecord[];
}

/** "Slim, niet druk": change ledger with evidence requirement, cooldowns, measurement and rollback (see change.ts). */
export interface ChangeLedger {
  /** Rejects (status "rejected" + rejectionCode) without evidence, during cooldown, or when doing nothing is better. */
  propose(agentId: string, p: ChangeProposal, taskId?: string): Promise<ChangeRecord>;
  get(id: string): ChangeRecord | undefined;
  /**
   * Gate pre-check for a requiresChangeProposal call. ok for the proposing agent while the record is "proposed",
   * or "applied"/"measuring" within the same task (multi-step apply). Refused when another change of the same
   * resource and kind was applied after this record was created (closes the cooldown race).
   */
  authorize(id: string, by: { agentId: string; taskId?: string }): { ok: true; record: ChangeRecord } | { ok: false; reason: string };
  /** Called by the gate after the first successful call; idempotent. Schedules the change.measure job at measureAt. */
  markApplied(id: string, baseline?: number): ChangeRecord;
  /** Keep or revert (rollback task) and store the lesson; result undefined = could not be measured ("inconclusive"). */
  evaluate(id: string, result: number | undefined, opts?: { baseline?: number; evidence?: Evidence[] }): Promise<ChangeRecord>;
  list(filter?: { resource?: string; status?: ChangeRecord["status"][]; agentId?: string }): ChangeRecord[];
  stats(filter?: { agentId?: string; since?: string }): ChangeLedgerStats;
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
  /** Computed from durable state (see AgentStatus); survives restarts. */
  status(id: string): AgentStatus;
  templates(): { slug: string; name: string; description: string }[];
  installTemplate(slug: string, overrides?: Partial<AgentDefinition>): AgentDefinition;
  /** Draft from a plain description, not saved. Autonomy at most 2, every non-read action kind on "ask". */
  draftAgent(description: string): Promise<AgentDefinition>;
}

// ── Memory (packages/memory) ──────────────────────────────────────────────────────────────
export interface MemoryService {
  write(item: MemoryDraft, actor: string): MemoryItem;
  /**
   * write(), unless the same fact is already stored in the draft's scope (the dedupe captureFromTurn uses: the same
   * text, a near-identical item, or what the relation model calls a duplicate); an update supersedes the old item.
   * Returns the item that holds the fact and whether it was stored now. Optional: callers without it use write().
   */
  remember?(item: MemoryDraft, actor: string): Promise<{ item: MemoryItem; stored: boolean }>;
  supersede(oldId: string, next: MemoryDraft, actor: string): MemoryItem;
  get(id: string): MemoryItem | undefined;
  search(q: z.input<typeof MemorySearch>): Promise<MemoryHit[]>;
  /**
   * Snapshot (profile + core, frozen per sessionId: thread id for chats, task id for tasks) + per-turn recall,
   * within a token budget, ready to put in the prompt. Web-sourced recall is fenced as untrusted.
   */
  contextFor(agent: AgentDefinition, query: string, opts?: { maxTokens?: number; sessionId?: string }): Promise<string[]>;
  /** Extract candidate facts from a finished turn (cheap/local model, CapturedFacts), dedupe, contradiction-check, store. */
  captureFromTurn(agent: AgentDefinition, transcript: ChatMessage[], runId: string): Promise<MemoryItem[]>;
  journal(limit?: number): MemoryJournalEntry[];
  history(itemId: string): MemoryJournalEntry[];
  undo(journalId: string, actor: string): void;
  undoBatch(batchId: string, actor: string): { undone: number; failed: { id: string; error: string }[] };
  forget(id: string, actor: string): void;
  /** Nightly maintenance: merge, promote, re-check stale facts, resolve contradictions, episodes -> lessons. */
  dream(): Promise<DreamResult>;
}

// ── Skills (packages/skills) ──────────────────────────────────────────────────────────────
export interface SkillService {
  list(): SkillMeta[];
  get(id: string): SkillMeta | undefined;
  /** Required skills for the task type + the agent's fixed set + top-3 by multilingual embedding search. */
  offer(agent: AgentDefinition, task: { type: string; text: string }): Promise<SkillOffer>;
  /** Returns the SKILL.md body (and lists references/). Records the load and publishes run.skill.loaded. */
  load(skillId: string, runId: string, agentId?: string): Promise<{ body: string; references: string[]; version: string }>;
  /** SKILL.md body for viewing; records nothing. */
  body(skillId: string): Promise<string>;
  /** Loads recorded for a run (the engine fills Run.skillsLoaded from this). */
  loadsForRun(runId: string): { skillId: string; version: string; at: string }[];
  /** Engine check before a task starts: missing required skills block the start. */
  assertRequiredLoaded(taskType: string, runId: string): { ok: true } | { ok: false; missing: string[] };
  feedback(f: Omit<SkillFeedback, "id" | "at">): SkillFeedback;
  /**
   * Engine, once per finished run (idempotent per runId): attributes the outcome to every skill version loaded in it.
   * succeeded / nothing-needed count as success, failed / partially as failure, anything else is not counted.
   */
  recordOutcome(runId: string, outcome: RunOutcome | "stopped"): void;
  stats(skillId?: string): SkillStats[];
  /** kind "file": ref is a skill folder containing SKILL.md, or the path of a SKILL.md. */
  install(source: { kind: "github" | "url" | "file"; ref: string }): Promise<{ meta?: SkillMeta; scan: SkillScanReport }>;
  /** Agent-created or learned skill in TEAMBOT_HOME/skills, scanned before it is written (see CreateSkillInput). */
  create(input: CreateSkillInput, actor: string): Promise<{ meta?: SkillMeta; scan: SkillScanReport }>;
  /** New version runs as shadow; promoted when tests/results are equal or better, rolled back on regression. */
  proposeVersion(skillId: string, newBody: string, rationale: string): Promise<SkillMeta>;
  act(skillId: string, action: SkillAction): Promise<SkillMeta>;
  curate(): Promise<{ merged: number; archived: number; proposals: number }>;
}

// ── Knowledge & learning (packages/knowledge) ─────────────────────────────────────────────
export interface KnowledgeService {
  watchers(): Watcher[];
  upsertWatcher(w: Watcher): Watcher;
  /** Also removes its routine. */
  removeWatcher(id: string): boolean;
  runWatcher(id: string): Promise<KnowledgeItem[]>;
  search(query: string, agentId?: string, limit?: number): Promise<KnowledgeItem[]>;
  get(itemId: string): KnowledgeItem | undefined;
  /** User forwards a link/repo/tool/skill: evaluate honestly whether it adds anything. */
  evaluateForwarded(url: string, agentId: string): Promise<{ verdict: "useful" | "not-useful" | "unsure"; reasoning: string; proposals: LearningProposal[] }>;
  /** Post-task reflection -> learning proposals, activated per LearningProposal rules. Must be allowed to produce nothing. */
  reflect(run: Run, transcript: ChatMessage[]): Promise<LearningProposal[]>;
  proposals(status?: LearningProposal["status"]): LearningProposal[];
  act(proposalId: string, action: LearningAction): Promise<LearningProposal>;
}

// ── Automation (packages/automation) ──────────────────────────────────────────────────────
/**
 * wait(on) parks the job (status "waiting", waitFor = on) by throwing; signal(on) resumes it and the handler runs
 * again from the start, with signal data in job.payload.$signals[on]. A signal that arrives before the job parks is
 * kept. checkpoint(patch) merges into job.payload durably (save a submitted task id before parking, so a crash
 * never repeats the side effect). Handlers must therefore be re-entrant.
 */
export interface JobControl {
  heartbeat(): void;
  signal: AbortSignal;
  wait(on: string): never;
  checkpoint(patch: Record<string, unknown>): void;
}
export type JobHandler = (job: Job, ctl: JobControl) => Promise<unknown>;

export interface Scheduler {
  registerHandler(kind: string, handler: JobHandler, opts?: { timeoutMs?: number }): void;
  enqueue(queue: string, kind: string, payload: Record<string, unknown>, opts?: { runAt?: string; maxAttempts?: number; agentId?: string; routineId?: string }): Job;
  /** Resume jobs parked on wait(on). Single-use per key (see waitKey). */
  signal(on: string, data?: Record<string, unknown>): number;
  getJob(id: string): Job | undefined;
  jobs(filter?: { queue?: string; agentId?: string; routineId?: string; status?: Job["status"][]; limit?: number }): Job[];
  /** Cancels a queued, waiting or running job (aborts ctl.signal). */
  cancel(jobId: string): boolean;
  pause(scope: { agentId: string } | { queue: string }): void;
  resume(scope: { agentId: string } | { queue: string }): void;
  routines(): Routine[];
  upsertRoutine(r: Routine): Routine;
  removeRoutine(id: string): void;
  /** Upcoming runs for the calendar view. */
  calendar(fromIso: string, toIso: string): { routineId: string; at: string }[];
  /** Webhook trigger; token is checked against the routine's trigger token unless authenticated is true. */
  handleWebhook(path: string, body: unknown, opts?: { deliveryId?: string; token?: string; authenticated?: boolean }): { matched: number; jobIds: string[]; duplicate?: boolean };
  start(): void;
  /**
   * Graceful by default (waits for running jobs up to a grace period, then aborts them). abort: true aborts running
   * handlers at once (kill switch); their jobs go back to queued without using an attempt.
   */
  stop(opts?: { abort?: boolean }): Promise<void>;
}

// ── Security (packages/security) ──────────────────────────────────────────────────────────
/** What a caller of ToolGate.call passes. */
export interface ToolCallContext {
  agent: AgentDefinition;
  runId: string;
  taskId?: string;
  /** The call comes from a chat run (no task): only allowedInChat tools may run (tools.ts, chat scope). */
  chat?: boolean;
  signal?: AbortSignal;
}

/** What a tool handler receives from the gate. */
export interface ToolContext extends ToolCallContext {
  /** Injected by the gate from the vault for tools with requiresLogin; never shown to the model. */
  credentials?: Record<string, string>;
  /** Set when the call runs on the person's approval (fresh or a remembered grant): never ask again for it. */
  approvalId?: string;
  /** Paid tools book their spend: BudgetService.record + ToolResult.costUsd. */
  reportCost(usd: number): void;
  /** A gated call of the same run or task, to verify tool evidence (see Provenance). */
  lookupCall(callId: string): RecordedCall | undefined;
}

export type ToolHandler = (input: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;

export interface ToolGate {
  /** opts.describeCall: the tool's phrase for the title of its approval cards (ToolCallDescriber). */
  register(tool: ToolDescriptor, handler: ToolHandler, opts?: ToolRegistration): void;
  unregister(toolId: string): void;
  /** Tools this agent may see: base platform tools + access list + login availability, minus the never-list. Deferred ones included (flagged). */
  toolsFor(agent: AgentDefinition): ToolDescriptor[];
  /** Search over the agent's deferred tools (the engine bridge and the MCP server both use it). */
  search(agent: AgentDefinition, query: string, limit?: number): ToolDescriptor[];
  /**
   * Enforces policy (never wins), Rule of Two, budgets, change-proposal requirement (ChangeLedger.authorize, then
   * markApplied after success), approvals and audit. Never blocks on an approval: returns gate "pending-approval"
   * with approvalId (see callWithApproval). Publishes run.tool.call / run.tool.result.
   */
  call(call: ToolCall, ctx: ToolCallContext): Promise<ToolResult>;
  /** Kill switch: aborts running calls; refuses new ones until resumeAll(). */
  stopAll(opts?: { reason?: string }): { aborted: number };
  resumeAll(): void;
  halted(): boolean;
}

export interface ApprovalService {
  /** Publishes approval.requested; sets expiresAt (TTL per kind, default 24 h). */
  request(a: Omit<Approval, "id" | "status" | "createdAt" | "expiresAt">): Approval;
  /** First decision wins. Publishes approval.resolved and signals waitKey.approval(id). */
  decide(id: string, approve: boolean, scope: Approval["scope"], via: NonNullable<Approval["decidedVia"]>): Approval;
  get(id: string): Approval | undefined;
  pending(): Approval[];
  /**
   * Approved, denied and expired approvals (expiry counts as a decision), the most recently decided first. since: only
   * those decided at or after it; limit: at most this many (default 20). Old ones are pruned by the security sweep.
   */
  decided(opts?: { since?: string; limit?: number }): Approval[];
  /**
   * Resolves when decided or expired (in process). Durability comes from the stored approval: after a restart the
   * same call finds the same pending approval again.
   */
  waitFor(id: string, signal?: AbortSignal): Promise<Approval>;
}

export interface Vault {
  logins(): Login[];
  upsertLogin(l: Login): Login;
  /** Secrets are only readable by the gate/computer/providers/gateway/mcp packages, never exposed via API or to models. */
  setSecret(loginId: string, secret: Record<string, string>): Promise<void>;
  getSecret(loginId: string): Promise<Record<string, string> | undefined>;
  removeLogin(id: string): Promise<void>;
}

export interface AuditLog {
  append(actor: string, action: string, subject?: string, data?: Record<string, unknown>): AuditEntry;
  verify(): { ok: true } | { ok: false; brokenAt: number };
  list(fromSeq?: number, limit?: number): AuditEntry[];
}

/**
 * Spend is persisted (survives restarts). Who records: the ModelGateway for every model call with agentId, the
 * engine for CLI driver usage (drivers bypass the gateway), the gate for ToolContext.reportCost. Nobody else.
 */
/** How recorded usage was paid, and the CLI turns it stands for. */
export interface UsageMeta {
  /** "subscription": an agent CLI on the user's own login (costUsd is 0, the tokens count); default "api". */
  billing?: "api" | "subscription";
  /** Agent turns of an agent CLI this record closes (Budget.turnsPerDay); 0 for a one-shot side call. */
  turns?: number;
}

/**
 * Usage in a budget scope and period. tokens = input + output without cache reads (Budget.tokensPerDay); subscriptionTokens
 * is the part with billing "subscription"; turns = agent turns on an agent CLI.
 */
export interface BudgetUsage {
  usd: number;
  tokens: number;
  subscriptionTokens: number;
  turns: number;
}

export interface BudgetService {
  record(agentId: string, usage: Usage, runId?: string, meta?: UsageMeta): void;
  /** Returns false when a limit is reached; callers pause instead of continuing silently. */
  allow(agentId: string, estimateUsd?: number): boolean;
  /** No agentId/teamId = everything (Today's costTodayUsd). Days and months are local time. */
  spent(scope: { agentId?: string; teamId?: string; period: "day" | "month" }): number;
  /** USD, tokens and CLI turns in the scope (Today and AgentStatus show them next to the dollars). */
  usage(scope: { agentId?: string; teamId?: string; period: "day" | "month" }): BudgetUsage;
}

// ── Computer & browser (packages/computer) ────────────────────────────────────────────────
export interface ComputerService {
  /** Start or wake the agent's own computer. */
  acquire(agentId: string): Promise<ComputerSession>;
  release(agentId: string): Promise<void>;
  sessions(): ComputerSession[];
  /** Put stored browser sessions for permitted logins (loginUsableBy) into the agent's browser. */
  applyLogins(agentId: string): Promise<{ applied: string[]; missing: string[] }>;
  /** Opens the login station so the user logs in once; the session is stored in the vault. Publishes login.station. */
  startLoginStation(loginId: string): Promise<{ viewUrl: string }>;
  /** The user is done: save the session now and close the station. */
  finishLoginStation(loginId: string): Promise<{ saved: boolean; status: Login["status"] }>;
  cancelLoginStation(loginId: string): Promise<void>;
  /** Live view (JPEG frames) of an agent's browser; watching keeps it awake but never starts it. Ends on abort. */
  screencast(agentId: string, signal?: AbortSignal): AsyncIterable<Frame>;
  stationScreencast(loginId: string, signal?: AbortSignal): AsyncIterable<Frame>;
  hostState(): HostControl;
  /** "Go ahead" for host control (optionally for ms), or lift an emergency stop. */
  allowHost(ms?: number): HostControl;
  /** Emergency stop of host control (stop hotkey, kill switch). */
  stopHost(): HostControl;
  /** Desktop shell presence: user-idle signal and proof the indicator + stop hotkey are up. */
  reportPresence(p: Presence): void;
  /** Tools this package contributes (browser_*, computer_*, shell in the agent's sandbox). */
  tools(): ToolEntry[];
}

// ── MCP (packages/mcp) ────────────────────────────────────────────────────────────────────
/** Per-run access to TeamBot's own MCP server, bound to one agent and run (see TEAMBOT_MCP). */
export interface McpRunAccess {
  token: string;
  /** Streamable HTTP on loopback with the token as Bearer header. */
  http: McpServerConfig;
  /** Same server as a stdio proxy command; the token travels in its env. */
  stdio: McpServerConfig;
  /** Invalidates the token (also when the run's signal aborts or the TTL passes). */
  revoke(): void;
}

export interface McpHub {
  servers(): McpServerConfig[];
  status(id?: string): McpServerStatus[];
  upsert(cfg: McpServerConfig): Promise<McpServerStatus>;
  remove(id: string): Promise<void>;
  /** Starts an OAuth sign-in for a server in state needs-auth. */
  startAuth(id: string): Promise<{ authorizationUrl?: string }>;
  /** Connects and registers each server's tools into the ToolGate as "mcp:<server>:<tool>". Never throws. */
  connectAll(gate: ToolGate): Promise<void>;
  /** Starts TeamBot's own MCP server (loopback HTTP + stdio proxy) over the gate. Calls go through callWithApproval. */
  serveTeamBotTools(gate: ToolGate): Promise<{ stdioCommand: string[]; httpUrl: string }>;
  issueRunAccess(scope: { agent: AgentDefinition; runId: string; taskId?: string; signal?: AbortSignal; ttlMs?: number }): Promise<McpRunAccess>;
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
  /** Applies Settings.channels (starts, stops or restarts adapters). */
  configure(channels: ChannelSettings): Promise<ChannelStatus[]>;
  status(): ChannelStatus[];
  /** Short-lived pairing code for unknown senders and phones (QR + 8 chars, 5 min, single use). */
  createPairingCode(purpose: "device" | "channel-sender", opts?: { role?: SenderRole }): { code: string; expiresAt: string; qrPayload: string };
  /** undefined for an unknown or expired code; ServiceError 400 for an invalid platform or push token. */
  redeemPairingCode(code: string, device: Omit<Device, "id" | "pairedAt" | "revoked">): { device: DeviceView; token: string } | undefined;
  devices(): DeviceView[];
  setPushToken(deviceId: string, pushToken: string | undefined): DeviceView | undefined;
  revokeDevice(id: string): void;
  verifyDeviceToken(token: string): Device | undefined;
  senders(): ChannelSender[];
  revokeSender(channel: ChannelKind, senderId: string): void;
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface NotificationInput {
  title: string;
  body: string;
  priority: "low" | "normal" | "high" | "urgent";
  reason: "needs-you" | "important-change" | "summary" | "info";
  link?: string;
}

/**
 * Quiet unless useful: pushes only needs-you / important-change; the rest goes into the daily summary.
 * Approvals are turned into needs-you alerts by the Notifier itself (from approval.requested); never notify for them.
 */
export interface Notifier {
  notify(n: NotificationInput): void;
  reportPresence(p: Presence): Where;
  /** VAPID public key for Web Push; undefined when Web Push is not configured. */
  webPushPublicKey(): Promise<string | undefined>;
}

// ── Conversation store (packages/orchestrator) ────────────────────────────────────────────
export interface ThreadStore {
  threads(agentId?: string): Thread[];
  get(threadId: string): Thread | undefined;
  messages(threadId: string, limit?: number): Message[];
  /** Publishes message.created (the gateway forwards agent messages to the thread's channel). */
  append(m: Omit<Message, "id" | "at">): Message;
  create(agentId: string, title: string, channel?: ChannelKind): Thread;
}

export type { Evidence, ApprovalScope };
