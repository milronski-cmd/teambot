import type { Clock, EventBus, GoalService, Job, Locale, Notifier, Orchestrator, Scheduler } from "@teambot/contracts";
import type { Db } from "@teambot/store";
import type { WakeTimer } from "./wake.ts";

export type PauseScope = Parameters<Scheduler["pause"]>[0];

export type WebhookResult = ReturnType<Scheduler["handleWebhook"]>;

/** One structured line for the daily summary; the summary writer renders it through i18n. */
export interface SummaryEntry {
  id: string;
  at: string;
  routineId?: string;
  agentId?: string;
  /** "nothing" lines are folded per routine per local day (data.count, data.firstAt). */
  kind: "nothing" | "result" | "failed" | "missed" | "skipped-paused" | "watch-error";
  data: Record<string, unknown>;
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

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  headers?: { get(name: string): string | null };
  /** Streamed body. When present the watchers read at most 2 MB of it and never call text(). */
  body?: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array> | null;
}

export type FetchLike = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<FetchResponseLike>;

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface SchedulerDeps {
  db: Db;
  bus: EventBus;
  /** Quiet notifications; when absent, "notification" events are published on the bus. */
  notifier?: Pick<Notifier, "notify">;
  /**
   * When present, a default "routine.run" handler submits each run as a task and waits (durably) for it; cancel()
   * and stopWork() cancel the submitted task. With listTasks, a run that crashed between submit and saving the task
   * id adopts its task instead of submitting a second one.
   */
  orchestrator?: Pick<Orchestrator, "submit" | "getTask" | "cancel"> & Partial<Pick<Orchestrator, "listTasks">>;
  /** Reads Goal.reviewCron and Goal.status for "goal-check" triggers. */
  goals?: Pick<GoalService, "get">;
  /** Keeps one Windows wake timer for the next routine with wakePc. Use createDryRunWakeTimer() in tests. */
  wakeTimer?: WakeTimer;
  email?: EmailSource;
  /** For feed and page-change polling. Default: createSafeFetch() (SSRF guard, 2 MB cap). An injected fetch must guard itself. */
  fetch?: FetchLike;
  now?: Clock;
  logger?: Logger;
  /**
   * Settings.locale: a getter, read each time a text is written (a fixed value is fine for tests). The language of
   * routine notifications and the system messages this package writes for the person (CONTRACT-DECISIONS section 16). Default "nl".
   */
  locale?: Locale | (() => Locale);
  /** IANA zone for goal-check cron and the daily folding of summary lines; defaults to the system zone. */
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
  /** Finished jobs (succeeded, cancelled, failed) older than this are purged; unfinished jobs are never deleted. */
  retentionDays?: number;
  /** Signal keys (pending or delivered) older than this are forgotten. */
  signalTtlDays?: number;
  /** Graceful stop(): how long running jobs may finish before they are aborted and put back in the queue. */
  shutdownGraceMs?: number;
  /** stop({ abort: true }) and the end of a graceful stop: how long to wait for aborted handlers to settle. */
  abortWaitMs?: number;
  /** After an opt-in timeout aborts a handler, how long it may take to stop before its job is failed anyway. */
  timeoutGraceMs?: number;
  folderDebounceMs?: number;
  /** Wake the PC this long before the routine is due. */
  wakeLeadMs?: number;
  routineMaxAttempts?: number;
}

/** The Scheduler contract plus what only the composition root, the server and tests call. */
export interface AutomationScheduler extends Scheduler {
  /** Requeues a failed (dead-letter) job with a fresh attempt budget. A routine run starts over with a new task. */
  retry(jobId: string): Job | undefined;
  deadLetters(limit?: number): Job[];
  /** Cancels every queued, waiting and running job in scope (and the tasks their routine runs submitted). Does not pause. */
  stopWork(scope: PauseScope): number;
  paused(): PauseScope[];
  runRoutineNow(id: string): Job;
  emitAppEvent(source: string, event: string, data?: Record<string, unknown>): number;
  summary(fromIso: string, toIso: string): SummaryEntry[];
  /** True between start() and stop(). */
  isRunning(): boolean;
  /** One scheduling pass; resolves when the jobs it started have settled. */
  tick(): Promise<void>;
  /** Resolves when no job and no poll is running. */
  idle(): Promise<void>;
}
