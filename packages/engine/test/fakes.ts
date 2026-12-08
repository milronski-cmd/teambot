import {
  AgentDefinition,
  newId,
  nowIso,
  type AgentDefinition as Agent,
  type ChatMessage,
  type GenerateChunk,
  type GenerateRequest,
  type ModelGateway,
  type SkillMeta,
  type SkillOffer,
  type SkillService,
  type TeamBotEvent,
  type ToolCall,
  type ToolContext,
  type ToolDescriptor,
  type ToolGate,
  type ToolHandler,
  type ToolResult,
  Task,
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

/** ToolGate fake: access list "*" or ids, optional deny list and pending-approval list; records calls. */
export class FakeGate implements ToolGate {
  readonly tools = new Map<string, { d: ToolDescriptor; h: ToolHandler }>();
  readonly calls: ToolCall[] = [];
  readonly denied = new Set<string>();
  readonly pending = new Map<string, string>();

  register(d: ToolDescriptor, h: ToolHandler): void {
    this.tools.set(d.id, { d, h });
  }
  unregister(id: string): void {
    this.tools.delete(id);
  }
  toolsFor(agent: Agent): ToolDescriptor[] {
    const allowed = agent.access.tools;
    return [...this.tools.values()].map((t) => t.d).filter((d) => allowed.includes("*") || allowed.includes(d.id));
  }
  async call(call: ToolCall, ctx: Omit<ToolContext, "credentials">): Promise<ToolResult> {
    this.calls.push(call);
    const base = { callId: call.id, durationMs: 0, costUsd: 0 };
    const t = this.tools.get(call.toolId);
    if (!t) return { ...base, ok: false, error: "unknown tool", gate: "denied" };
    if (this.denied.has(call.toolId)) return { ...base, ok: false, error: "policy: never", gate: "denied" };
    const approvalId = this.pending.get(call.toolId);
    if (approvalId) {
      this.pending.delete(call.toolId);
      return { ...base, ok: false, error: "waiting for approval", output: { approvalId }, gate: "pending-approval" };
    }
    try {
      return { ...base, ok: true, output: await t.h(call.input, ctx), gate: "allowed" };
    } catch (err) {
      return { ...base, ok: false, error: err instanceof Error ? err.message : String(err), gate: "allowed" };
    }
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

/** ModelGateway fake that plays a script of steps and records every request. */
export class ScriptedModel implements ModelGateway {
  readonly requests: GenerateRequest[] = [];
  private readonly steps: Step[];
  failModels = new Set<string>();

  constructor(steps: Step[]) {
    this.steps = [...steps];
  }

  async *stream(req: GenerateRequest): AsyncIterable<GenerateChunk> {
    this.requests.push({ ...req, messages: structuredClone(req.messages) });
    if (req.model && this.failModels.has(req.model)) throw new Error(`provider down: ${req.model}`);
    const step = this.steps.shift();
    if (!step) throw new Error("script exhausted");
    const chunks = typeof step === "function" ? await step(req) : step;
    for (const c of chunks) {
      req.signal?.throwIfAborted();
      yield c.type === "finish" && req.model ? { ...c, model: req.model } : c;
    }
  }
  async generate(): Promise<never> {
    throw new Error("not used");
  }
  async embed(): Promise<number[][]> {
    return [];
  }
  async resolve(): Promise<string> {
    return "anthropic:test-model";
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
  readonly loads: { skillId: string; runId: string }[] = [];
  readonly feedbacks: unknown[] = [];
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
  async load(skillId: string, runId: string) {
    if (this.failLoad.has(skillId) || !this.bodies.has(skillId)) throw new Error(`skill ${skillId} not found`);
    this.loads.push({ skillId, runId });
    return { body: this.bodies.get(skillId) ?? "", references: [], version: "1.0.0" };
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
  stats() {
    return [];
  }
  async install(): Promise<never> {
    throw new Error("not used");
  }
  async proposeVersion(): Promise<never> {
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

export function harness(steps: Step[], extra: Partial<EngineDeps> = {}): Harness {
  const db = Db.memory();
  const bus = new EventLog(db);
  const events: TeamBotEvent[] = [];
  bus.subscribe((e) => events.push(e));
  const gate = (extra.tools as FakeGate | undefined) ?? new FakeGate();
  const model = (extra.models as ScriptedModel | undefined) ?? new ScriptedModel(steps);
  const runtime = createAgentRuntime({ bus, db, models: model, tools: gate, ...extra, limits: { afterRun: "await", ...extra.limits } });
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

export function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
