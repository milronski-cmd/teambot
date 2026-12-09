import {
  AgentDefinition,
  newId,
  nowIso,
  PLATFORM_TOOLS,
  Task,
  type AgentDefinition as Agent,
  type ChatMessage,
  type CreateSkillInput,
  type GenerateChunk,
  type GenerateRequest,
  type ModelGateway,
  type ModelRef,
  type RecordedCall,
  type SkillMeta,
  type SkillOffer,
  type SkillService,
  type TeamBotEvent,
  type ToolCall,
  type ToolCallContext,
  type ToolDescriptor,
  type ToolGate,
  type ToolHandler,
  type ToolResult,
} from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { createAgentRuntime, type EngineDeps, type EngineRuntime } from "../src/index.ts";

export function makeAgent(over: Record<string, unknown> = {}): Agent {
  return AgentDefinition.parse({
    id: "agt_seo",
    slug: "seo",
    name: "Sam",
    role: "SEO specialist",
    instructions: "You look after the websites' search rankings.",
    model: { primary: "anthropic:test-model" },
    access: { tools: ["*"] },
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ...over,
  });
}

export function makeTask(over: Record<string, unknown> = {}): Task {
  return Task.parse({
    id: "tsk_1",
    title: "Check rankings",
    goal: "Find out whether the home page needs changes",
    ownerAgentId: "agt_seo",
    createdBy: "user",
    createdAt: nowIso(),
    updatedAt: nowIso(),
    ...over,
  });
}

export function tool(id: string, over: Partial<ToolDescriptor> = {}): ToolDescriptor {
  return {
    id,
    name: id,
    description: `Tool ${id}`,
    inputSchema: { type: "object", properties: {} },
    capabilities: [],
    action: "read",
    source: "core",
    requiresChangeProposal: false,
    deferred: false,
    ...over,
  };
}

const BASE_TOOLS = new Set(Object.entries(PLATFORM_TOOLS).filter(([, t]) => t.base).map(([id]) => id));

/**
 * ToolGate fake with the v2 contract semantics the engine relies on: base platform tools are always visible,
 * pending approvals return approvalId and a re-submit with approvalId runs the call, handlers get lookupCall over
 * the calls of the same run or task. Like the real gate it enforces access on call too. Records every call.
 */
export class FakeGate implements ToolGate {
  readonly tools = new Map<string, { d: ToolDescriptor; h: ToolHandler }>();
  readonly calls: ToolCall[] = [];
  readonly recorded: RecordedCall[] = [];
  readonly denied = new Set<string>();
  /** toolId -> approvalId: the first call of that tool waits for this approval. */
  readonly pending = new Map<string, string>();
  readonly searches: string[] = [];
  private stopped = false;

  register(d: ToolDescriptor, h: ToolHandler): void {
    this.tools.set(d.id, { d, h });
  }
  unregister(id: string): void {
    this.tools.delete(id);
  }
  toolsFor(agent: Agent): ToolDescriptor[] {
    const allowed = agent.access.tools;
    return [...this.tools.values()].map((t) => t.d).filter((d) => !this.denied.has(d.id) && (BASE_TOOLS.has(d.id) || allowed.includes("*") || allowed.includes(d.id)));
  }
  search(agent: Agent, query: string, limit = 10): ToolDescriptor[] {
    this.searches.push(query);
    const words = query.toLowerCase().split(/\W+/).filter((w) => w.length > 1);
    return this.toolsFor(agent)
      .filter((d) => d.deferred)
      .map((d) => ({ d, score: words.filter((w) => `${d.id} ${d.description}`.toLowerCase().includes(w)).length }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.d);
  }
  async call(call: ToolCall, ctx: ToolCallContext): Promise<ToolResult> {
    this.calls.push(call);
    const base = { callId: call.id, durationMs: 0, costUsd: 0 };
    const t = this.tools.get(call.toolId);
    if (this.stopped) return { ...base, ok: false, error: "halted", gate: "denied" };
    if (!t) return { ...base, ok: false, error: "unknown tool", gate: "denied" };
    const allowed = ctx.agent.access.tools;
    if (!BASE_TOOLS.has(call.toolId) && !allowed.includes("*") && !allowed.includes(call.toolId)) return { ...base, ok: false, error: "no access", gate: "denied" };
    if (this.denied.has(call.toolId)) return { ...base, ok: false, error: "policy: never", gate: "denied" };
    const approvalId = this.pending.get(call.toolId);
    if (approvalId && call.approvalId !== approvalId) return { ...base, ok: false, error: "waiting for approval", gate: "pending-approval", approvalId };
    const rec: RecordedCall = { id: call.id, toolId: call.toolId, runId: call.runId, ...(call.taskId ? { taskId: call.taskId } : {}), at: call.at, ok: false };
    this.recorded.push(rec);
    try {
      const output = await t.h(call.input, {
        ...ctx,
        ...(call.approvalId ? { approvalId: call.approvalId } : {}),
        reportCost: () => {},
        lookupCall: (id) => this.recorded.find((r) => r.id === id && (r.runId === call.runId || (r.taskId !== undefined && r.taskId === call.taskId))),
      });
      rec.ok = true;
      return { ...base, ok: true, output, gate: "allowed" };
    } catch (err) {
      return { ...base, ok: false, error: err instanceof Error ? err.message : String(err), gate: "allowed" };
    }
  }
  stopAll(): { aborted: number } {
    this.stopped = true;
    return { aborted: 0 };
  }
  resumeAll(): void {
    this.stopped = false;
  }
  halted(): boolean {
    return this.stopped;
  }
}

export type Step = GenerateChunk[] | ((req: GenerateRequest) => GenerateChunk[] | Promise<GenerateChunk[]>);

export const usage = (costUsd = 0.001) => ({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, costUsd });
export const say = (text: string): GenerateChunk[] => [
  { type: "text", delta: text },
  { type: "finish", reason: "stop", usage: usage(), model: "anthropic:test-model" },
];
export const callTool = (toolId: string, input: Record<string, unknown> = {}, callId = newId("call")): GenerateChunk[] => [
  { type: "tool-call", callId, toolId, input },
  { type: "finish", reason: "tool-calls", usage: usage(), model: "anthropic:test-model" },
];
export const callTools = (...calls: [string, Record<string, unknown>][]): GenerateChunk[] => [
  ...calls.map(([toolId, input]): GenerateChunk => ({ type: "tool-call", callId: newId("call"), toolId, input })),
  { type: "finish", reason: "tool-calls", usage: usage(), model: "anthropic:test-model" },
];

/** An error as the ModelGateway throws it (ModelErrorInfo). */
export function modelError(code: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`model error: ${code}`), { code, ...extra });
}

/** ModelGateway fake that plays a script of steps and records every request. A step may be an Error to throw. */
export class ScriptedModel implements ModelGateway {
  readonly requests: GenerateRequest[] = [];
  private readonly steps: (Step | Error)[];
  roles = new Map<string, ModelRef>();

  constructor(steps: (Step | Error)[]) {
    this.steps = [...steps];
  }

  async *stream(req: GenerateRequest): AsyncIterable<GenerateChunk> {
    this.requests.push({ ...req, messages: structuredClone(req.messages) });
    const step = this.steps.shift();
    if (!step) throw new Error("script exhausted");
    if (step instanceof Error) throw step;
    const chunks = typeof step === "function" ? await step(req) : step;
    for (const c of chunks) {
      req.signal?.throwIfAborted();
      yield c;
    }
  }
  async generate(): Promise<never> {
    throw new Error("not used");
  }
  async embed() {
    return { vectors: [], model: "test:embed" };
  }
  async resolve(role: string): Promise<ModelRef> {
    const ref = this.roles.get(role);
    if (!ref) throw modelError("no-model-for-role", { role });
    return ref;
  }
  async status() {
    return [];
  }
  get remaining(): number {
    return this.steps.length;
  }
}

/** SkillService fake with a fixed catalogue; records loads per run like the real service. */
export class FakeSkills implements SkillService {
  readonly metas = new Map<string, SkillMeta>();
  readonly bodies = new Map<string, string>();
  readonly loads: { skillId: string; runId: string; agentId?: string; version: string; at: string }[] = [];
  readonly feedbacks: unknown[] = [];
  readonly outcomes: { runId: string; outcome: string }[] = [];
  offerValue: SkillOffer = { required: [], fixed: [], suggested: [] };
  requiredFor = new Map<string, string[]>();
  failLoad = new Set<string>();

  add(id: string, body: string, requiredForTaskTypes: string[] = []): void {
    this.metas.set(id, {
      id,
      name: id,
      description: `How to do ${id}`,
      version: "1.0.0",
      path: `/skills/${id}`,
      source: { kind: "builtin" },
      trust: "official",
      requiredForTaskTypes,
      requiresTools: [],
      pinned: false,
      status: "active",
      triggers: { should: [], shouldNot: [] },
      updatedAt: nowIso(),
    });
    this.bodies.set(id, body);
    for (const t of requiredForTaskTypes) this.requiredFor.set(t, [...(this.requiredFor.get(t) ?? []), id]);
  }
  list() {
    return [...this.metas.values()];
  }
  get(id: string) {
    return this.metas.get(id);
  }
  async offer(_agent: Agent, task: { type: string; text: string }): Promise<SkillOffer> {
    return { ...this.offerValue, required: [...new Set([...this.offerValue.required, ...(this.requiredFor.get(task.type) ?? [])])] };
  }
  async load(skillId: string, runId: string, agentId?: string) {
    if (this.failLoad.has(skillId) || !this.bodies.has(skillId)) throw new Error(`skill ${skillId} not found`);
    this.loads.push({ skillId, runId, ...(agentId ? { agentId } : {}), version: "1.0.0", at: nowIso() });
    return { body: this.bodies.get(skillId) ?? "", references: [], version: "1.0.0" };
  }
  async body(skillId: string) {
    return this.bodies.get(skillId) ?? "";
  }
  loadsForRun(runId: string) {
    return this.loads.filter((l) => l.runId === runId).map((l) => ({ skillId: l.skillId, version: l.version, at: l.at }));
  }
  assertRequiredLoaded(taskType: string, runId: string): { ok: true } | { ok: false; missing: string[] } {
    const loaded = new Set(this.loads.filter((l) => l.runId === runId).map((l) => l.skillId));
    const missing = (this.requiredFor.get(taskType) ?? []).filter((s) => !loaded.has(s));
    return missing.length ? { ok: false, missing } : { ok: true };
  }
  feedback(f: Parameters<SkillService["feedback"]>[0]) {
    this.feedbacks.push(f);
    return { ...f, id: newId("skf"), at: nowIso() };
  }
  recordOutcome(runId: string, outcome: string): void {
    this.outcomes.push({ runId, outcome });
  }
  stats() {
    return [];
  }
  async install(): Promise<never> {
    throw new Error("not used");
  }
  async create(_input: CreateSkillInput): Promise<never> {
    throw new Error("not used");
  }
  async proposeVersion(): Promise<never> {
    throw new Error("not used");
  }
  async act(): Promise<never> {
    throw new Error("not used");
  }
  async curate() {
    return { merged: 0, archived: 0, proposals: 0 };
  }
}

export interface Harness {
  runtime: EngineRuntime;
  db: Db;
  bus: EventLog;
  gate: FakeGate;
  model: ScriptedModel;
  events: TeamBotEvent[];
  types: (runId?: string) => string[];
}

export function harness(steps: (Step | Error)[], extra: Partial<EngineDeps> = {}): Harness {
  const db = (extra.db as Db | undefined) ?? Db.memory();
  const bus = (extra.bus as EventLog | undefined) ?? new EventLog(db);
  const events: TeamBotEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const gate = (extra.tools as FakeGate | undefined) ?? new FakeGate();
  const model = (extra.models as ScriptedModel | undefined) ?? new ScriptedModel(steps);
  const runtime = createAgentRuntime({ bus, db, models: model, tools: gate, locale: () => "en", ...extra, limits: { afterRun: "await", ...extra.limits } });
  const types = (runId?: string) => events.filter((e) => !runId || e.runId === runId).map((e) => e.type);
  return { runtime, db, bus, gate, model, events, types };
}

export function textOf(messages: ChatMessage[]): string {
  return messages.flatMap((m) => m.parts.map((p) => (p.type === "text" ? p.text : ""))).join("\n");
}

export function lastToolResult(req: GenerateRequest): unknown {
  const tool = [...req.messages].reverse().find((m) => m.role === "tool");
  const part = tool?.parts.find((p) => p.type === "tool-result");
  return part && part.type === "tool-result" ? part.output : undefined;
}

/** callId of the last tool result in the request (the engine's ToolCall id). */
export function lastCallId(req: GenerateRequest): string | undefined {
  const tool = [...req.messages].reverse().find((m) => m.role === "tool");
  const part = tool?.parts.find((p) => p.type === "tool-result");
  return part && part.type === "tool-result" ? part.callId : undefined;
}

export function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
