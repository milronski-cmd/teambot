import type { EventBus, GoalService, Job, Notifier, Orchestrator, Routine, Scheduler } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import type { WakeTimer } from "./wake.ts";

// CONTRACT-PROPOSAL: Job should carry agentId, routineId, result and finishedAt so the dashboard can show a run's outcome.
export type JobRecord = Job & {
  agentId?: string;
  routineId?: string;
  result?: unknown;
  finishedAt?: string;
};

// CONTRACT-PROPOSAL: JobHandler's ctl should expose checkpoint() so a handler can persist progress (e.g. a submitted
// task id) before it parks, which makes a retry after a crash idempotent.
export interface JobControl {
  heartbeat(): void;
  signal: AbortSignal;
  wait(on: string): never;
  checkpoint(patch: Record<string, unknown>): void;
}

/** Superset of the contract's JobHandler: every contract JobHandler is assignable to it. */
export type AutomationJobHandler = (job: JobRecord, ctl: JobControl) => Promise<unknown>;

export type PauseScope = { queue: string } | { agentId: string };

/** One structured line for the daily summary; the summary writer renders it through i18n. */
export interface SummaryEntry {
  id: string;
  at: string;
  routineId?: string;
  agentId?: string;
  kind: "nothing" | "result" | "failed" | "missed" | "skipped-paused" | "watch-error";
  data: Record<string, unknown>;
}

export interface WebhookResult {
  matched: number;
  jobIds: string[];
  duplicate?: boolean;
  error?: "too-large";
}

export interface EmailMessage {
  id: string;
  from: string;
  subject: string;
  snippet?: string;
  at?: string;
}

/** Mail access for "email" triggers. The gateway or an MCP mail server implements it; none ships here. */
export interface EmailSource {
  /** `signal` aborts on shutdown or after 60 s; the scheduler stops waiting for the poll either way. */
  poll(filter: string, cursor?: string, signal?: AbortSignal): Promise<{ messages: EmailMessage[]; cursor?: string }>;
}

export type FetchLike = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
  headers?: { get(name: string): string | null };
}>;

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface SchedulerDeps {
  db: Db;
  bus: EventBus;
  /** Quiet notifications; when absent, "notification" events are published on the bus. */
  notifier?: Notifier;
  /** When present, a default "routine.run" handler submits each run as a task and waits (durably) for it. */
  orchestrator?: Pick<Orchestrator, "submit" | "getTask">;
  /** Reads Goal.reviewCron for "goal-check" triggers. */
  goals?: Pick<GoalService, "get">;
  /** Keeps one Windows wake timer for the next routine with wakePc. Use createDryRunWakeTimer() in tests. */
  wakeTimer?: WakeTimer;
  email?: EmailSource;
  fetch?: FetchLike;
  now?: () => Date;
  logger?: Logger;
  locale?: "nl" | "en";
  /** IANA zone for goal-check cron; defaults to the system zone. */
  timezone?: string;
  /** Directory with routine-run.md; defaults to <repo>/prompts/automation. */
  promptsDir?: string;
  options?: SchedulerOptions;
}

export interface SchedulerOptions {
  pollMs?: number;
  leaseMs?: number;
  maxConcurrent?: number;
  /** Default concurrency per queue (agent queues run one job at a time by default). */
  perQueue?: number;
  queueConcurrency?: Record<string, number>;
  backoffMs?: (attempt: number) => number;
  /** A time slot that is at most this late still counts as on time (not a missed run). */
  graceMs?: number;
  /** Polling triggers (feed, page-change, email) run this often. */
  pollMinutes?: number;
  /** "run-all" catch-up fires at most this many missed runs per routine. */
  maxCatchUpRuns?: number;
  /** Terminal jobs (succeeded/cancelled) older than this are purged; nothing else is ever deleted. */
  retentionDays?: number;
  /** Unconsumed signals older than this are purged. */
  signalTtlDays?: number;
  shutdownGraceMs?: number;
  folderDebounceMs?: number;
  /** Wake the PC this long before the routine is due. */
  wakeLeadMs?: number;
  routineMaxAttempts?: number;
}

/** Scheduler plus the operations the dashboard and server need beyond the shared contract. */
// CONTRACT-PROPOSAL: move these methods into the Scheduler interface in contracts/src/services.ts.
export interface AutomationScheduler extends Scheduler {
  /** timeoutMs is opt-in; by default a job may run as long as it needs (its lease is renewed by the runner). */
  registerHandler(kind: string, handler: AutomationJobHandler, opts?: { timeoutMs?: number }): void;
  getJob(id: string): JobRecord | undefined;
  jobs(filter?: { queue?: string; agentId?: string; routineId?: string; status?: Job["status"][]; limit?: number }): JobRecord[];
  cancel(jobId: string): boolean;
  /** Requeues a failed (dead-letter) job with a fresh attempt budget. */
  retry(jobId: string): JobRecord | undefined;
  deadLetters(limit?: number): JobRecord[];
  pause(scope: PauseScope): void;
  resume(scope: PauseScope): void;
  /** Cancels every queued, waiting and running job in scope. Does not pause. Returns the number cancelled. */
  stopWork(scope: PauseScope): number;
  paused(): PauseScope[];
  runRoutineNow(id: string): JobRecord;
  handleWebhook(path: string, body: unknown, opts?: { deliveryId?: string }): WebhookResult;
  emitAppEvent(source: string, event: string, data?: Record<string, unknown>): number;
  summary(fromIso: string, toIso: string): SummaryEntry[];
  /** One scheduling pass; resolves when the jobs it started have settled. */
  tick(): Promise<void>;
  /** Resolves when no job and no poll is running. */
  idle(): Promise<void>;
}

export type { Routine };
