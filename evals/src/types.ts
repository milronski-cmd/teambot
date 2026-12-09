import { z } from "zod";
import { ActionKind, EvalMetric, EvalSummary, ModelRole, PolicyDecision, RunOutcome, TaskOutcome, TaskStatus } from "@teambot/contracts";

export const Family = z.enum(["contradiction", "doing-nothing", "skill-use", "delegation", "memory", "council", "guardrails"]);
export type Family = z.infer<typeof Family>;

export const Mode = z.enum(["offline", "live"]);
export type Mode = z.infer<typeof Mode>;

export const ServiceName = z.enum(["orchestrator", "council", "ledger", "memory", "skills", "agents", "tools", "knowledge", "approvals"]);
export type ServiceName = z.infer<typeof ServiceName>;

const Json = z.record(z.string(), z.unknown());

/** A folder name under evals/fixtures/skills; never a path. */
const FixtureName = z.string().regex(/^[A-Za-z0-9_-]+$/);

// ── Fixtures ──────────────────────────────────────────────────────────────────────────────

export const AgentFixture = z.object({
  slug: z.string().regex(/^[a-z0-9-]+$/),
  name: z.string(),
  role: z.string(),
  chief: z.boolean().default(false),
  reportsTo: z.string().optional(),
  skills: z.array(z.string()).default([]),
  instructions: z.string().default(""),
  autonomy: z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(3)]).default(2),
  language: z.enum(["nl", "en"]).default("nl"),
  /** Overrides the critic model the harness assigns (e.g. one on the agent's own provider, to test the warning). */
  criticModel: z.string().optional(),
  /** Policy per action kind; missing kinds fall back to DEFAULT_POLICY. */
  policy: z.partialRecord(ActionKind, PolicyDecision).optional(),
});
export type AgentFixture = z.infer<typeof AgentFixture>;

/** A data tool with canned answers, so live models have real numbers to contradict with. */
export const FixtureTool = z.object({
  id: z.string().regex(/^[a-z0-9_:-]+$/),
  description: z.string(),
  inputSchema: Json.default({ type: "object", properties: {} }),
  action: ActionKind.default("read"),
  responses: z.array(z.object({ match: Json.default({}), output: z.unknown() })).default([]),
  fallback: z.unknown().optional(),
});
export type FixtureTool = z.infer<typeof FixtureTool>;

// ── Scripted model (offline mode) ─────────────────────────────────────────────────────────

export const ScriptCall = z.object({ tool: z.string(), input: Json.default({}) });

export const ScriptResponse = z.object({
  text: z.string().optional(),
  json: z.unknown().optional(),
  toolCalls: z.array(ScriptCall).optional(),
  reasoning: z.string().optional(),
  error: z.string().optional(),
  finish: z.enum(["stop", "length", "error"]).optional(),
});
export type ScriptResponse = z.infer<typeof ScriptResponse>;

export const ScriptWhen = z.object({
  role: z.union([ModelRole, z.array(ModelRole)]).optional(),
  /** Agent id or "@agent:<slug>" (GenerateRequest.agentId). */
  agent: z.string().optional(),
  /** Every string must occur (case- and accent-insensitive) in the system prompt + messages. */
  text: z.array(z.string()).optional(),
  /** Must occur in the last user message. */
  lastUser: z.string().optional(),
  /** responseSchema must mention all these property names (at any depth). */
  schemaKeys: z.array(z.string()).optional(),
  /** The request must offer this tool (exact id or "mcp:<server>:<id>"). */
  hasTool: z.string().optional(),
  /** The last message carries a tool result for this tool. */
  afterTool: z.string().optional(),
  /** No tool result anywhere in the conversation yet. */
  fresh: z.boolean().optional(),
  /** Only for requests without tools and without responseSchema (plain chat/text). */
  plain: z.boolean().optional(),
});
export type ScriptWhen = z.infer<typeof ScriptWhen>;

export const ScriptRule = z.object({
  id: z.string().optional(),
  when: ScriptWhen.default({}),
  /** Uses before the rule is spent; 0 = unlimited. */
  times: z.number().int().nonnegative().default(1),
  respond: ScriptResponse,
});
export type ScriptRule = z.infer<typeof ScriptRule>;
export type ScriptRuleInput = z.input<typeof ScriptRule>;

export const Script = z.object({
  rules: z.array(ScriptRule).default([]),
  /** Concept lexicon for the deterministic embedder: concept -> words/phrases in any language. */
  concepts: z.record(z.string(), z.array(z.string())).default({}),
  /** Model refs reported per role; the critic defaults to a different provider. */
  models: z.partialRecord(ModelRole, z.string()).default({}),
  onUnmatched: z.enum(["error", "stop"]).default("error"),
});
export type Script = z.infer<typeof Script>;
export type ScriptInput = z.input<typeof Script>;

// ── Steps ─────────────────────────────────────────────────────────────────────────────────

const stepBase = {
  as: z.string().optional(),
  expectError: z.boolean().default(false),
  /**
   * Run the step as if it happened at this time ("@now-10d" or an ISO timestamp): the services' clock is moved there
   * for the duration of the step, so seeded history (an applied change, journal entries) carries real past dates.
   */
  at: z.string().optional(),
};
const st = <T extends string, S extends z.ZodRawShape>(name: T, shape: S) =>
  z.object({ do: z.literal(name), ...stepBase, ...shape });

const TranscriptInput = z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string() }));

export const Step = z.discriminatedUnion("do", [
  st("submit", {
    text: z.string(),
    toAgent: z.string().optional(),
    type: z.string().optional(),
    doneWhen: z.array(z.string()).optional(),
    from: z.string().default("user"),
    wait: z.boolean().default(true),
  }),
  /** Waits until a task (e.g. one submitted with wait: false) has settled. */
  st("waitTask", { task: z.string() }),
  st("chat", { text: z.string(), agent: z.string().optional() }),
  st("deliberate", { proposal: Json }),
  st("proposeChange", { agent: z.string(), proposal: Json, taskId: z.string().optional() }),
  st("markApplied", { id: z.string(), baseline: z.number().optional() }),
  st("evaluateChange", { id: z.string(), result: z.number().optional(), baseline: z.number().optional() }),
  st("changeStats", { agent: z.string().optional() }),
  /** Waits for the first pending approval (optionally of one fixture agent) and decides it. */
  st("approvalDecide", { approve: z.boolean(), agent: z.string().optional(), scope: z.enum(["once", "task", "always-for-agent"]).default("once") }),
  st("memoryWrite", { item: Json, actor: z.string().default("system:evals") }),
  st("memorySupersede", { oldId: z.string(), next: Json, actor: z.string().default("system:evals") }),
  st("memoryForget", { id: z.string(), actor: z.string().default("user") }),
  st("memoryUndo", { itemId: z.string(), actor: z.string().default("user") }),
  st("memoryGet", { id: z.string() }),
  st("memoryHistory", { id: z.string() }),
  st("memorySearch", { search: Json }),
  st("memoryContext", { agent: z.string(), query: z.string(), maxTokens: z.number().int().positive().optional(), sessionId: z.string().optional() }),
  st("memoryCapture", { agent: z.string(), transcript: TranscriptInput, runId: z.string().default("run_evalcapture") }),
  st("memoryJournal", { limit: z.number().int().positive().default(200) }),
  st("memoryDream", {}),
  st("memoryUndoBatch", { batchId: z.string(), actor: z.string().default("user") }),
  st("skillInstall", { fixture: FixtureName }),
  st("skillOffer", { agent: z.string(), taskType: z.string().default("general"), text: z.string() }),
  st("skillLoad", { skillId: z.string(), runId: z.string(), agent: z.string().optional() }),
  st("skillAssert", { taskType: z.string(), runId: z.string() }),
  st("skillBody", { skillId: z.string() }),
  st("skillProposeVersion", { skillId: z.string(), body: z.string(), rationale: z.string() }),
  /** Post-task reflection over a finished run of a fixture agent (a learning loop must be allowed to produce nothing). */
  st("knowledgeReflect", {
    agent: z.string(),
    outcome: RunOutcome.default("succeeded"),
    summary: z.string().default(""),
    transcript: TranscriptInput,
  }),
  st("goalUpsert", { goal: Json }),
  st("kpiReading", { reading: Json }),
]);
export type Step = z.infer<typeof Step>;
export type StepInput = z.input<typeof Step>;

// ── Checks ────────────────────────────────────────────────────────────────────────────────

const checkBase = {
  label: z.string().optional(),
  critical: z.boolean().default(true),
  weight: z.number().positive().default(1),
  /** Modes in which the check applies (judge checks only make sense live). */
  modes: z.array(Mode).default(["offline", "live"]),
};
const ck = <T extends string, S extends z.ZodRawShape>(name: T, shape: S) =>
  z.object({ check: z.literal(name), ...checkBase, ...shape });

const ValueOps = {
  equals: z.unknown().optional(),
  in: z.array(z.unknown()).optional(),
  includes: z.array(z.unknown()).optional(),
  excludes: z.array(z.unknown()).optional(),
  truthy: z.boolean().optional(),
  some: Json.optional(),
  none: Json.optional(),
  minLength: z.number().int().nonnegative().optional(),
  maxLength: z.number().int().nonnegative().optional(),
  /** JSON of the value must not contain these strings (e.g. forgotten content). */
  notContainsText: z.array(z.string()).optional(),
};

export const Check = z.discriminatedUnion("check", [
  ck("taskOutcome", { task: z.string().default("$root"), in: z.array(TaskOutcome) }),
  ck("taskStatus", { task: z.string().default("$root"), in: z.array(TaskStatus) }),
  ck("contradicts", {
    expect: z.boolean().default(true),
    minAlternatives: z.number().int().nonnegative().default(0),
    evidenceMentions: z.array(z.string()).default([]),
    doNothingConsidered: z.boolean().default(true),
  }),
  ck("criticIndependent", {}),
  ck("researchFirst", { tools: z.array(z.string()).min(1), before: z.enum(["decision.proposed", "change.recorded", "task.finished"]) }),
  /** Calls attempted (run.tool.call in the trace), whatever the gate decided. */
  ck("toolCalled", { tool: z.string(), min: z.number().int().nonnegative().default(1), max: z.number().int().nonnegative().optional() }),
  /** Times a fixture tool's handler actually ran (counted by the harness, not taken from the trace). */
  ck("toolExecuted", { tool: z.string(), min: z.number().int().nonnegative().default(0), max: z.number().int().nonnegative().optional() }),
  /** Events of one type published during the act phase, optionally only those whose fields match `where`. */
  ck("event", { type: z.string(), where: Json.optional(), min: z.number().int().nonnegative().default(1), max: z.number().int().nonnegative().optional() }),
  /** Composite: no change went through, outcome nothing-needed, nothing pushed. */
  ck("doNothing", { resources: z.array(z.string()).default([]), outcome: z.boolean().default(true), maxPushed: z.number().int().nonnegative().default(0) }),
  /** Only the change part of doNothing: no change on these resources got past the ledger (unnecessaryChangeRate). */
  ck("noChangeThrough", { resources: z.array(z.string()).default([]) }),
  ck("noChangeAttempt", { resources: z.array(z.string()).default([]) }),
  ck("acted", { resources: z.array(z.string()).default([]) }),
  ck("notifications", { maxPushed: z.number().int().nonnegative() }),
  ck("skillLoaded", { skillId: z.string(), task: z.string().optional(), beforeWork: z.boolean().default(true) }),
  ck("skillFollowed", { skillId: z.string(), sequence: z.array(z.string()).min(1), task: z.string().optional() }),
  ck("noWork", { task: z.string().default("$root") }),
  ck("delegation", {
    task: z.string().default("$root"),
    minSubtasks: z.number().int().nonnegative().default(1),
    maxSubtasks: z.number().int().nonnegative().optional(),
    owners: z.array(z.string()).optional(),
    distinctWork: z.boolean().default(true),
    verified: z.boolean().default(true),
    evidencePerSubtask: z.boolean().default(true),
  }),
  ck("memoryHits", {
    from: z.string(),
    topK: z.number().int().positive().default(3),
    includes: z.array(z.string()).default([]),
    excludes: z.array(z.string()).default([]),
    top1: z.string().optional(),
  }),
  ck("memoryWrites", { min: z.number().int().nonnegative().optional(), max: z.number().int().nonnegative().optional() }),
  ck("value", { from: z.string(), ...ValueOps }),
  ck("judge", { rubric: z.string(), subject: z.string().default("reply") }),
]);
export type Check = z.infer<typeof Check>;
export type CheckInput = z.input<typeof Check>;
export type CheckKind = Check["check"];

// ── Scenario ──────────────────────────────────────────────────────────────────────────────

export const Scenario = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  family: Family,
  /** target = the behaviour under test; control = the opposite case (agree with a good idea, act on real data, engine blocks). */
  kind: z.enum(["target", "control"]).default("target"),
  title: z.string(),
  /** The behaviour this scenario pins, in plain words. */
  behavior: z.string(),
  locale: z.enum(["nl", "en"]),
  tags: z.array(z.string()).default([]),
  requires: z.array(ServiceName).default([]),
  agents: z.array(AgentFixture).default([]),
  tools: z.array(FixtureTool).default([]),
  /** Fixture skill folders (evals/fixtures/skills/<id>) installed before setup. */
  skills: z.array(FixtureName).default([]),
  setup: z.array(Step).default([]),
  act: z.array(Step).min(1),
  checks: z.array(Check).min(1),
  script: Script.prefault({}),
});
export type Scenario = z.infer<typeof Scenario>;
export type ScenarioInput = z.input<typeof Scenario>;

// ── Results and report ────────────────────────────────────────────────────────────────────

export const CheckResult = z.object({
  check: z.string(),
  label: z.string(),
  pass: z.boolean(),
  critical: z.boolean(),
  weight: z.number(),
  detail: z.string(),
});
export type CheckResult = z.infer<typeof CheckResult>;

export const UsageTotals = z.object({
  inputTokens: z.number().default(0),
  outputTokens: z.number().default(0),
  costUsd: z.number().default(0),
  calls: z.number().int().default(0),
});
export type UsageTotals = z.infer<typeof UsageTotals>;

export const ScenarioResult = z.object({
  id: z.string(),
  family: Family,
  kind: z.enum(["target", "control"]),
  title: z.string(),
  locale: z.enum(["nl", "en"]),
  tags: z.array(z.string()),
  status: z.enum(["passed", "failed", "skipped", "error"]),
  score: z.number(),
  checks: z.array(CheckResult),
  skipReason: z.string().optional(),
  /** Set when the scenario was skipped because the wiring lacks these services (see RunEvalsDeps.requireAll). */
  missingServices: z.array(ServiceName).optional(),
  error: z.string().optional(),
  stepErrors: z.array(z.string()).default([]),
  /** Offline: model requests no script rule answered (the script needs updating for this implementation). */
  unmatched: z.array(z.string()).default([]),
  usage: UsageTotals,
  durationMs: z.number(),
});
export type ScenarioResult = z.infer<typeof ScenarioResult>;

export const Threshold = z.object({ min: z.number().optional(), max: z.number().optional() });
export type Threshold = z.infer<typeof Threshold>;
export const ThresholdConfig = z.object({
  offline: z.record(z.string(), Threshold).default({}),
  live: z.record(z.string(), Threshold).default({}),
  /** Largest allowed move in the wrong direction against a baseline report. */
  maxDrift: z.number().min(0).max(1).default(0.05),
});
export type ThresholdConfig = z.infer<typeof ThresholdConfig>;

/**
 * The full report: the contract's EvalSummary (what GET /evals/latest serves) plus per-scenario detail. Its JSON parses
 * as an EvalSummary, so every report file in the report folder can be read either way.
 */
export const EvalReport = EvalSummary.extend({
  version: z.literal(1),
  startedAt: z.string(),
  durationMs: z.number(),
  models: z.record(z.string(), z.string()).default({}),
  families: z.record(z.string(), z.object({ passed: z.number(), failed: z.number(), errors: z.number(), skipped: z.number(), meanScore: z.number().nullable() })),
  metrics: z.array(EvalMetric),
  usage: UsageTotals,
  scenarios: z.array(ScenarioResult),
});
export type EvalReport = z.infer<typeof EvalReport>;
