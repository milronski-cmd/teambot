import {
  AgentDefinition,
  Approval,
  Task,
  newId,
  type Assignment,
  type Evidence,
  type GenerateChunk,
  type GenerateRequest,
  type Job,
  type JobHandler,
  type MemoryItem,
  type ModelGateway,
  type ModelRef,
  type ModelRole,
  type ProviderStatus,
} from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";

export const T0 = new Date("2026-12-01T09:00:00.000Z");

export class Clock {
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
  criticRole: ModelRef | undefined;
  /** Model the gateway reports as used, to simulate a provider fallback. */
  actualModel: Record<ModelRef, ModelRef> = {};

  constructor(opts: { criticRole?: ModelRef; replies?: Record<ModelRef, Reply[]> } = {}) {
    this.criticRole = opts.criticRole;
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
    if (role === "critic" && this.criticRole) return this.criticRole;
    throw new Error(`no model for role ${role}`);
  }

  stream(): AsyncIterable<GenerateChunk> {
    throw new Error("not used");
  }
  async embed(): Promise<number[][]> {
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

export function makeAgent(over: Partial<AgentDefinition> & { primary?: ModelRef } = {}): AgentDefinition {
  const { primary, ...rest } = over;
  return AgentDefinition.parse({
    id: "agt_seo",
    slug: "seo",
    name: "SEO",
    role: "SEO specialist",
    model: { primary: primary ?? "anthropic:claude-sonnet-5-5" },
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
  request(a: Omit<Approval, "id" | "status" | "createdAt">): Approval {
    const approval = Approval.parse({ ...a, id: newId("apr"), status: "pending", createdAt: new Date().toISOString() });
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
  enqueue(queue: string, kind: string, payload: Record<string, unknown>, opts: { runAt?: string; maxAttempts?: number } = {}): Job {
    const now = new Date().toISOString();
    const job: Job = {
      id: newId("job"),
      queue,
      kind,
      payload,
      status: "queued",
      attempts: 0,
      maxAttempts: opts.maxAttempts ?? 3,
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
    const ctl = {
      heartbeat() {},
      signal: new AbortController().signal,
      wait(): never {
        throw new Error("not used");
      },
    };
    return handler(job, ctl);
  }
}

export class FakeMemory {
  items: MemoryItem[] = [];
  write(item: Omit<MemoryItem, "id" | "createdAt" | "updatedAt"> & { id?: string }, _actor: string): MemoryItem {
    const now = new Date().toISOString();
    const full: MemoryItem = { ...item, id: item.id ?? newId("mem"), createdAt: now, updatedAt: now };
    this.items.push(full);
    return full;
  }
}

export class FakeTasks {
  created: { assignment: Assignment; from: string; task: Task }[] = [];
  submit = async (assignment: Assignment, from: string): Promise<Task> => {
    const now = new Date().toISOString();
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

export function bus() {
  const db = Db.memory();
  const events = new EventLog(db);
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
