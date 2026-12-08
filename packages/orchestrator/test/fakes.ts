import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  newId,
  nowIso,
  type AgentRuntime,
  type EventBus,
  type GenerateRequest,
  type Job,
  type JobHandler,
  type ModelGateway,
  type Routine,
  type Run,
  type RunRequest,
  type Scheduler,
  type Usage,
} from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";

export class WaitSignal extends Error {
  readonly on: string;
  constructor(on: string) {
    super(`wait:${on}`);
    this.on = on;
  }
}

/** In-memory scheduler with the durable-job semantics the orchestrator relies on: park on wait(on), resume on signal(on). */
export function createFakeScheduler() {
  const handlers = new Map<string, JobHandler>();
  const jobs = new Map<string, Job>();
  const routines = new Map<string, Routine>();
  let running = 0;
  let stopped = false;
  const errors: unknown[] = [];

  const run = (job: Job) => {
    if (stopped) return;
    running++;
    setImmediate(async () => {
      const handler = handlers.get(job.kind);
      job.status = "running";
      job.attempts++;
      const ac = new AbortController();
      try {
        if (!handler) throw new Error(`no handler for ${job.kind}`);
        await handler(job, {
          heartbeat() {},
          signal: ac.signal,
          wait(on: string): never {
            throw new WaitSignal(on);
          },
        });
        job.status = "succeeded";
      } catch (err) {
        if (err instanceof WaitSignal) {
          job.status = "waiting";
          job.waitFor = err.on;
        } else {
          job.status = "failed";
          job.lastError = String(err);
          errors.push(err);
        }
      } finally {
        running--;
      }
    });
  };

  const scheduler: Scheduler & {
    jobs: Map<string, Job>;
    errors: unknown[];
    idle(): Promise<void>;
    parked(): Job[];
  } = {
    jobs,
    errors,
    registerHandler(kind, handler) {
      handlers.set(kind, handler);
    },
    enqueue(queue, kind, payload, opts) {
      const now = nowIso();
      const job: Job = { id: newId("job"), queue, kind, payload, status: "queued", attempts: 0, maxAttempts: opts?.maxAttempts ?? 3, runAt: opts?.runAt ?? now, createdAt: now, updatedAt: now };
      jobs.set(job.id, job);
      run(job);
      return job;
    },
    signal(on) {
      let n = 0;
      for (const job of jobs.values()) {
        if (job.status === "waiting" && job.waitFor === on) {
          delete job.waitFor;
          job.status = "queued";
          run(job);
          n++;
        }
      }
      return n;
    },
    routines: () => [...routines.values()],
    upsertRoutine(r) {
      routines.set(r.id, r);
      return r;
    },
    removeRoutine(id) {
      routines.delete(id);
    },
    calendar: () => [],
    start() {},
    async stop() {
      stopped = true;
    },
    async idle() {
      for (let i = 0; i < 2000; i++) {
        await new Promise((r) => setImmediate(r));
        if (running === 0 && ![...jobs.values()].some((j) => j.status === "queued" || j.status === "running")) {
          await new Promise((r) => setImmediate(r));
          if (running === 0 && ![...jobs.values()].some((j) => j.status === "queued" || j.status === "running")) return;
        }
      }
      throw new Error("scheduler did not become idle");
    },
    parked: () => [...jobs.values()].filter((j) => j.status === "waiting"),
  };
  return scheduler;
}

/** `ended`: the run is over even with a non-final status, like the engine's paused runs (run.finished before run() returns). */
export type TurnReply = { text: string; status?: Run["status"]; usage?: Partial<Usage>; error?: string; useOutputField?: boolean; ended?: boolean } | Error;

/** Runtime fake: a script decides each turn's answer; text is streamed as run.text events like the engine does. */
export function createFakeRuntime(events: EventBus, script: (req: RunRequest, n: number) => TurnReply | Promise<TurnReply>) {
  const calls: RunRequest[] = [];
  const stopped: string[] = [];
  const runtime: AgentRuntime & { calls: RunRequest[]; stopped: string[] } = {
    calls,
    stopped,
    async run(req) {
      calls.push(req);
      const reply = await script(req, calls.length);
      if (reply instanceof Error) throw reply;
      const run: Run = {
        id: newId("run"),
        agentId: req.agent.id,
        ...(req.task ? { taskId: req.task.id } : {}),
        ...(req.threadId ? { threadId: req.threadId } : {}),
        model: "fake:model",
        status: "running",
        skillsLoaded: [],
        usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, costUsd: 0.001, ...reply.usage },
        startedAt: nowIso(),
      };
      const ids = { agentId: run.agentId, runId: run.id, ...(run.taskId ? { taskId: run.taskId } : {}) };
      events.publish({ type: "run.started", ...ids, data: run });
      if (!reply.useOutputField) events.publish({ type: "run.text", ...ids, data: { delta: reply.text, messageId: newId("msg") } });
      const final: Run & { output?: string } = { ...run, status: reply.status ?? "succeeded", ...(reply.error ? { error: reply.error } : {}), ...(reply.useOutputField ? { output: reply.text } : {}) };
      if (reply.ended || (final.status !== "waiting-approval" && final.status !== "paused")) {
        final.endedAt = nowIso();
        events.publish({ type: "run.finished", ...ids, data: final });
      }
      return final;
    },
    async steer() {},
    async stop(runId) {
      stopped.push(runId);
    },
  };
  return runtime;
}

/** Model gateway fake: `answer` gets each request and returns the JSON (or text) to hand back. */
export function createFakeModels(answer: (req: GenerateRequest) => unknown) {
  const calls: GenerateRequest[] = [];
  const usage = { inputTokens: 3, outputTokens: 2, cachedInputTokens: 0, costUsd: 0.0001 };
  const models: ModelGateway & { calls: GenerateRequest[] } = {
    calls,
    async *stream() {},
    async generate(req) {
      calls.push(req);
      const out = answer(req);
      if (out instanceof Error) throw out;
      return typeof out === "string" ? { text: out, usage, model: "fake:cheap" } : { text: JSON.stringify(out), json: out, usage, model: "fake:cheap" };
    },
    async embed(texts) {
      return texts.map(() => [0]);
    },
    async resolve() {
      return "fake:cheap";
    },
    async status() {
      return [];
    },
  };
  return models;
}

export function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "tb5-orch-"));
}

export function newDb() {
  const db = Db.memory();
  const events = new EventLog(db);
  return { db, events };
}

export const reply = (out: Record<string, unknown>, prose = "Klaar."): { text: string } => ({ text: `${prose}\n\n\`\`\`json\n${JSON.stringify(out)}\n\`\`\`` });
