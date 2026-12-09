import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  newId,
  nowIso,
  RunReport,
  systemClock,
  type AgentRuntime,
  type Approval,
  type Clock,
  type EventBus,
  type Evidence,
  type GenerateRequest,
  type Job,
  type JobControl,
  type JobHandler,
  type ModelGateway,
  type Provenance,
  type Routine,
  type Run,
  type RunRequest,
  type RunStatus,
  type Scheduler,
  type Usage,
} from "@teambot/contracts";
import { Db, EventLog } from "@teambot/store";
import { afterAll } from "vitest";

export class WaitSignal extends Error {
  readonly on: string;
  constructor(on: string) {
    super(`wait:${on}`);
    this.on = on;
  }
}

/** A clock tests move by hand. */
export function createClock(start = "2026-03-02T09:00:00.000Z") {
  let ms = Date.parse(start);
  const clock: Clock & { advance(by: number): void } = Object.assign(() => new Date(ms), {
    advance(by: number) {
      ms += by;
    },
  });
  return clock;
}

const ALIVE = new Set<Job["status"]>(["queued", "running", "waiting"]);

/**
 * In-memory scheduler with the semantics of the real one (packages/automation): wait(on) parks the job and the whole
 * handler runs again on signal(on); a signal with no job waiting is kept and consumed by the next park on that key;
 * jobs with a future runAt and timer waits run on runDue(); cancel() aborts ctl.signal.
 */
export function createFakeScheduler(clock: Clock = systemClock) {
  const handlers = new Map<string, JobHandler>();
  const all = new Map<string, Job>();
  const routines = new Map<string, Routine>();
  const pending = new Map<string, number>();
  const controllers = new Map<string, AbortController>();
  const pausedScopes = new Set<string>();
  const signals: string[] = [];
  let running = 0;
  let stopped = false;
  const errors: unknown[] = [];

  const due = (job: Job) => Date.parse(job.runAt) <= clock().getTime();
  const held = (job: Job) => pausedScopes.has(`queue:${job.queue}`) || (job.agentId !== undefined && pausedScopes.has(`agent:${job.agentId}`));

  const run = (job: Job) => {
    if (stopped || job.status !== "queued" || !due(job) || held(job)) return;
    job.status = "running";
    job.attempts++;
    running++;
    const ac = new AbortController();
    controllers.set(job.id, ac);
    setImmediate(async () => {
      let waitOn: string | undefined;
      const ctl: JobControl = {
        heartbeat() {},
        signal: ac.signal,
        wait(on: string): never {
          waitOn = on;
          throw new WaitSignal(on);
        },
        checkpoint(patch) {
          job.payload = { ...job.payload, ...patch };
        },
      };
      try {
        const handler = handlers.get(job.kind);
        if (!handler) throw new Error(`no handler for ${job.kind}`);
        job.result = await handler(job, ctl);
        if (job.status === "running" && waitOn === undefined) job.status = "succeeded";
      } catch (err) {
        if (job.status === "running" && waitOn === undefined) {
          job.status = "failed";
          job.lastError = String(err);
          errors.push(err);
        }
      } finally {
        running--;
        controllers.delete(job.id);
        if (job.status === "running" && waitOn !== undefined) park(job, waitOn);
      }
    });
  };

  const park = (job: Job, on: string) => {
    const kept = pending.get(on) ?? 0;
    if (kept > 0) {
      if (kept === 1) pending.delete(on);
      else pending.set(on, kept - 1);
      job.status = "queued";
      run(job);
      return;
    }
    job.status = "waiting";
    job.waitFor = on;
  };

  const resumeWaiting = (on: string) => {
    let n = 0;
    for (const job of all.values()) {
      if (job.status === "waiting" && job.waitFor === on) {
        delete job.waitFor;
        job.status = "queued";
        job.runAt = nowIso(clock);
        run(job);
        n++;
      }
    }
    return n;
  };

  const scheduler = {
    errors,
    /** Every key signaled, in order. */
    signals,
    registerHandler(kind: string, handler: JobHandler) {
      handlers.set(kind, handler);
    },
    enqueue(queue: string, kind: string, payload: Record<string, unknown>, opts?: { runAt?: string; maxAttempts?: number; agentId?: string; routineId?: string }) {
      const now = nowIso(clock);
      const job: Job = {
        id: newId("job"),
        queue,
        kind,
        payload,
        status: "queued",
        attempts: 0,
        maxAttempts: opts?.maxAttempts ?? 3,
        ...(opts?.agentId ? { agentId: opts.agentId } : {}),
        ...(opts?.routineId ? { routineId: opts.routineId } : {}),
        runAt: opts?.runAt ?? now,
        createdAt: now,
        updatedAt: now,
      };
      all.set(job.id, job);
      run(job);
      return job;
    },
    signal(on: string) {
      signals.push(on);
      const n = resumeWaiting(on);
      if (n === 0 && !on.startsWith("app:")) pending.set(on, (pending.get(on) ?? 0) + 1);
      return n;
    },
    getJob: (id: string) => all.get(id),
    jobs(filter: { queue?: string; agentId?: string; status?: Job["status"][] } = {}) {
      return [...all.values()].filter(
        (j) => (!filter.queue || j.queue === filter.queue) && (!filter.agentId || j.agentId === filter.agentId) && (!filter.status || filter.status.includes(j.status)),
      );
    },
    cancel(jobId: string) {
      const job = all.get(jobId);
      if (!job || !ALIVE.has(job.status)) return false;
      job.status = "cancelled";
      delete job.waitFor;
      controllers.get(jobId)?.abort(new Error("job cancelled"));
      return true;
    },
    pause(scope: { agentId: string } | { queue: string }) {
      pausedScopes.add("agentId" in scope ? `agent:${scope.agentId}` : `queue:${scope.queue}`);
    },
    resume(scope: { agentId: string } | { queue: string }) {
      pausedScopes.delete("agentId" in scope ? `agent:${scope.agentId}` : `queue:${scope.queue}`);
      for (const job of all.values()) run(job);
    },
    routines: () => [...routines.values()],
    upsertRoutine(r: Routine) {
      routines.set(r.id, r);
      return r;
    },
    removeRoutine(id: string) {
      routines.delete(id);
    },
    calendar: () => [],
    handleWebhook: () => ({ matched: 0, jobIds: [] }),
    start() {},
    async stop() {
      stopped = true;
    },
    /** Starts jobs whose runAt has come and resumes timer waits that are due. */
    runDue() {
      for (const job of all.values()) {
        if (job.status === "waiting" && job.waitFor?.startsWith("timer:") && Date.parse(job.waitFor.slice("timer:".length)) <= clock().getTime()) resumeWaiting(job.waitFor);
        else run(job);
      }
    },
    async idle() {
      const busy = () => running > 0 || [...all.values()].some((j) => j.status === "queued" && due(j) && !held(j) && !stopped);
      for (let i = 0; i < 5000; i++) {
        await new Promise((r) => setImmediate(r));
        if (!busy()) {
          await new Promise((r) => setTimeout(r, 1));
          if (!busy()) return;
        }
      }
      throw new Error("scheduler did not become idle");
    },
    parked: () => [...all.values()].filter((j) => j.status === "waiting"),
    pendingSignals: () => new Map(pending),
  } satisfies Scheduler & Record<string, unknown>;
  return scheduler;
}

/** What one turn does: end with a report (task runs), a final text (chat), a run status, or throw. */
export type TurnScript =
  | {
      report?: Partial<Omit<RunReport, "outcome">> & { outcome: RunReport["outcome"] };
      text?: string;
      status?: RunStatus;
      usage?: Partial<Usage>;
      error?: string;
    }
  | Error;

/** Runtime fake with the engine's v2 shape: start() publishes run.started and returns at once; done ends the run. */
export function createFakeRuntime(events: EventBus, script: (req: RunRequest, n: number, run: Run) => TurnScript | Promise<TurnScript>, clock: Clock = systemClock) {
  const calls: RunRequest[] = [];
  const stopped: string[] = [];
  const runs = new Map<string, Run>();
  const stoppers = new Map<string, () => void>();

  const end = (run: Run, patch: Partial<Run>): Run => {
    const final: Run = { ...run, ...patch, endedAt: nowIso(clock) };
    runs.set(run.id, final);
    stoppers.delete(run.id);
    events.publish({ type: "run.finished", agentId: run.agentId, runId: run.id, ...(run.taskId ? { taskId: run.taskId } : {}), data: final });
    return final;
  };

  const runtime = {
    calls,
    stopped,
    runs,
    start(req: RunRequest): { run: Run; done: Promise<Run> } {
      calls.push(req);
      const n = calls.length;
      const run: Run = {
        id: newId("run"),
        agentId: req.agent.id,
        ...(req.task ? { taskId: req.task.id } : {}),
        ...(req.threadId ? { threadId: req.threadId } : {}),
        model: "fake:model",
        status: "running",
        skillsLoaded: [],
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 },
        startedAt: nowIso(clock),
      };
      runs.set(run.id, run);
      events.publish({ type: "run.started", agentId: run.agentId, runId: run.id, ...(run.taskId ? { taskId: run.taskId } : {}), data: run });
      const stoppedRun = new Promise<Run>((resolve) => stoppers.set(run.id, () => resolve(end(run, { status: "stopped" }))));
      const scripted = (async () => {
        const out = await script(req, n, run);
        if (!stoppers.has(run.id)) return runs.get(run.id) as Run;
        if (out instanceof Error) return end(run, { status: "failed", error: out.message, usage: { ...run.usage, costUsd: 0.001 } });
        const report = out.report ? RunReport.parse({ by: "agent", summary: "", ...out.report }) : undefined;
        const status = out.status ?? (report?.outcome === "paused" || report?.outcome === "ask-user" ? "paused" : "succeeded");
        const text = out.text ?? report?.summary;
        return end(run, {
          status,
          usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, costUsd: 0.001, ...out.usage },
          ...(report ? { report } : {}),
          ...(text ? { output: text } : {}),
          ...(out.error ? { error: out.error } : {}),
        });
      })();
      return { run, done: Promise.race([scripted, stoppedRun]) };
    },
    async run(req: RunRequest): Promise<Run> {
      return runtime.start(req).done;
    },
    async steer() {},
    async stop(runId: string) {
      stopped.push(runId);
      stoppers.get(runId)?.();
    },
    get: (id: string) => runs.get(id),
    list(filter: { agentId?: string; taskId?: string; status?: RunStatus[]; limit?: number } = {}) {
      return [...runs.values()]
        .reverse()
        .filter((r) => (!filter.agentId || r.agentId === filter.agentId) && (!filter.taskId || r.taskId === filter.taskId) && (!filter.status || filter.status.includes(r.status)))
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
        .slice(0, filter.limit ?? 100);
    },
  } satisfies AgentRuntime & Record<string, unknown>;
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
      return { vectors: texts.map(() => [0]), model: "fake:embed" };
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

const made: string[] = [];
afterAll(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** A temp dir that is removed after the tests of the file that imports this module (each test file gets its own). */
export function tempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "tb5-orch-"));
  made.push(dir);
  return dir;
}

export function newDb() {
  const db = Db.memory();
  const events = new EventLog(db);
  return { db, events };
}

export const ev = (claim: string, kind: Provenance["kind"] = "tool", extra: Partial<Evidence> & { ref?: string } = {}): Evidence => {
  const { ref, ...rest } = extra;
  return { claim, source: { kind, at: "2026-03-01T00:00:00.000Z", ...(ref ? { ref } : {}) }, trust: "unverified", ...rest };
};

export const approval = (p: { id: string; agentId: string; taskId?: string; runId?: string; status?: Approval["status"] }): Approval => ({
  id: p.id,
  agentId: p.agentId,
  ...(p.taskId ? { taskId: p.taskId } : {}),
  ...(p.runId ? { runId: p.runId } : {}),
  kind: "tool-call",
  title: "Publiceren",
  explanation: "De agent wil publiceren.",
  payload: {},
  status: p.status ?? "pending",
  createdAt: "2026-03-01T00:00:00.000Z",
});

export const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
