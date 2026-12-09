import {
  AgentDefinition,
  Approval,
  MemoryItem,
  Task,
  newId,
  type Assignment,
  type Embeddings,
  type Evidence,
  type GenerateChunk,
  type GenerateRequest,
  type Job,
  type JobControl,
  type JobHandler,
  type MemoryDraft,
  type MemoryHit,
  type MemorySearch,
  type ModelGateway,
  type ModelRef,
  type ModelRole,
  type ProviderStatus,
  type RecordedCall,
  type ToolContext,
} from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import type { z } from "zod";

export const T0 = new Date("2026-12-01T09:00:00.000Z");

export class TestClock {
  t: Date;
  constructor(start: Date = T0) {
    this.t = new Date(start);
  }
  now = (): Date => new Date(this.t);
  advanceDays(days: number): void {
    this.t = new Date(this.t.getTime() + days * 86_400_000);
  }
}

type Reply = unknown | Error;

/** Scripted ModelGateway: each model ref has a queue of replies (objects become JSON). No network. */
export class FakeModels implements ModelGateway {
  calls: GenerateRequest[] = [];
  replies: Record<ModelRef, Reply[]>;
  roles: Partial<Record<ModelRole, ModelRef>>;
  /** Model the gateway reports as used, to simulate a provider fallback. */
  actualModel: Record<ModelRef, ModelRef> = {};

  constructor(opts: { criticRole?: ModelRef; roles?: Partial<Record<ModelRole, ModelRef>>; replies?: Record<ModelRef, Reply[]> } = {}) {
    this.roles = { ...opts.roles, ...(opts.criticRole ? { critic: opts.criticRole } : {}) };
    this.replies = opts.replies ?? {};
  }

  async generate(req: GenerateRequest) {
    this.calls.push(req);
    const ref = req.model ?? "unset:model";
    const next = this.replies[ref]?.shift();
    if (next === undefined) throw new Error(`no scripted reply for ${ref}`);
    if (next instanceof Error) throw next;
    const text = typeof next === "string" ? next : JSON.stringify(next);
    return {
      text,
      usage: { inputTokens: 10, outputTokens: 10, cachedInputTokens: 0, costUsd: 0 },
      model: this.actualModel[ref] ?? ref,
    };
  }

  async resolve(role: ModelRole): Promise<ModelRef> {
    const ref = this.roles[role];
    if (ref) return ref;
    throw new Error(`no model for role ${role}`);
  }

  stream(): AsyncIterable<GenerateChunk> {
    throw new Error("not used");
  }
  async embed(): Promise<Embeddings> {
    throw new Error("not used");
  }
  async status(): Promise<ProviderStatus[]> {
    return [];
  }

  userText(i: number): string {
    const part = this.calls[i]?.messages[0]?.parts[0];
    return part?.type === "text" ? part.text : "";
  }
}

export function makeAgent(over: Partial<AgentDefinition> & { primary?: ModelRef; fallback?: ModelRef[] } = {}): AgentDefinition {
  const { primary, fallback, ...rest } = over;
  return AgentDefinition.parse({
    id: "agt_seo",
    slug: "seo",
    name: "SEO",
    role: "SEO specialist",
    model: { primary: primary ?? "anthropic:claude-sonnet-5-5", fallback: fallback ?? [] },
    criticModel: "openai:gpt-5.5",
    autonomy: 2,
    language: "nl",
    createdAt: T0.toISOString(),
    updatedAt: T0.toISOString(),
    ...rest,
  });
}

export class FakeAgents {
  map = new Map<string, AgentDefinition>();
  constructor(...agents: AgentDefinition[]) {
    for (const a of agents) this.map.set(a.id, a);
  }
  get(id: string): AgentDefinition | undefined {
    return this.map.get(id);
  }
}

export class FakeApprovals {
  requests: Approval[] = [];
  request(a: Omit<Approval, "id" | "status" | "createdAt" | "expiresAt">): Approval {
    const approval = Approval.parse({ ...a, id: newId("apr"), status: "pending", createdAt: T0.toISOString() });
    this.requests.push(approval);
    return approval;
  }
}

export class FakeScheduler {
  handlers = new Map<string, JobHandler>();
  jobs: Job[] = [];
  registerHandler(kind: string, handler: JobHandler): void {
    this.handlers.set(kind, handler);
  }
  enqueue(queue: string, kind: string, payload: Record<string, unknown>, opts: { runAt?: string; maxAttempts?: number; agentId?: string } = {}): Job {
    const now = T0.toISOString();
    const job: Job = {
      id: newId("job"),
      queue,
      kind,
      payload,
      status: "queued",
      attempts: 0,
      maxAttempts: opts.maxAttempts ?? 3,
      ...(opts.agentId ? { agentId: opts.agentId } : {}),
      runAt: opts.runAt ?? now,
      createdAt: now,
      updatedAt: now,
    };
    this.jobs.push(job);
    return job;
  }
  async run(job: Job): Promise<unknown> {
    const handler = this.handlers.get(job.kind);
    if (!handler) throw new Error(`no handler for ${job.kind}`);
    const ctl: JobControl = {
      heartbeat() {},
      signal: new AbortController().signal,
      wait(): never {
        throw new Error("not used");
      },
      checkpoint() {},
    };
    return handler(job, ctl);
  }
}

export class FakeMemory {
  items: MemoryItem[] = [];
  writes: { item: MemoryItem; actor: string }[] = [];
  searches: z.input<typeof MemorySearch>[] = [];
  write(draft: MemoryDraft, actor: string): MemoryItem {
    const now = T0.toISOString();
    const item = MemoryItem.parse({ ...draft, id: draft.id ?? newId("mem"), createdAt: now, updatedAt: now });
    this.items.push(item);
    this.writes.push({ item, actor });
    return item;
  }
  async search(q: z.input<typeof MemorySearch>): Promise<MemoryHit[]> {
    this.searches.push(q);
    return this.items
      .filter((i) => !q.kinds || q.kinds.includes(i.kind))
      .slice(0, q.limit ?? 12)
      .map((item) => ({ item, score: 1, why: "keyword" as const }));
  }
}

export class FakeTasks {
  created: { assignment: Assignment; from: string; task: Task }[] = [];
  submit = async (assignment: Assignment, from: string): Promise<Task> => {
    const now = T0.toISOString();
    const task = Task.parse({
      id: newId("tsk"),
      title: assignment.text.slice(0, 60),
      goal: assignment.text,
      type: assignment.type ?? "general",
      doneWhen: assignment.doneWhen ?? [],
      ownerAgentId: assignment.toAgentId ?? "agt_chief",
      createdBy: from,
      createdAt: now,
      updatedAt: now,
    });
    this.created.push({ assignment, from, task });
    return task;
  };
}

export function bus(clock?: TestClock) {
  const db = Db.memory();
  const events = new EventLog(db, clock ? { now: clock.now } : {});
  return { db, events };
}

export function ev(claim: string, value: string | undefined, source: Partial<Evidence["source"]> = {}): Evidence {
  return {
    claim,
    ...(value === undefined ? {} : { value }),
    source: { kind: "tool", title: "DataForSEO", ref: "dataforseo.keyword_volume", at: T0.toISOString(), ...source },
    trust: "official",
  };
}

/** A ToolContext as the gate hands it to a handler, with the calls the gate recorded for this run. */
export function toolCtx(opts: { agent?: AgentDefinition; runId?: string; taskId?: string; calls?: RecordedCall[] } = {}): ToolContext {
  const agent = opts.agent ?? makeAgent();
  const runId = opts.runId ?? "run_1";
  const calls = new Map((opts.calls ?? []).map((c) => [c.id, c]));
  return {
    agent,
    runId,
    ...(opts.taskId ? { taskId: opts.taskId } : {}),
    reportCost() {},
    lookupCall: (id) => calls.get(id),
  };
}

export function recorded(id: string, at: Date | string, over: Partial<RecordedCall> = {}): RecordedCall {
  return { id, toolId: "gsc_query", runId: "run_1", at: typeof at === "string" ? at : at.toISOString(), ok: true, ...over };
}
