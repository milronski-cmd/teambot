import {
  Assignment,
  JOB_KIND,
  newId,
  normalizeResourceKey,
  nowIso,
  ServiceError,
  systemClock,
  Task,
  TaskOutcome,
  waitKey,
  type AgentDefinition,
  type AgentRegistry,
  type AgentRuntime,
  type AgentStatus,
  type Approval,
  type BudgetService,
  type ChangeLedger,
  type ChangeRecord,
  type ChannelKind,
  type Clock,
  type EventBus,
  type Evidence,
  type Job,
  type JobControl,
  type JobHandler,
  type MemoryService,
  type ModelGateway,
  type ModelRole,
  type Notifier,
  type NotificationInput,
  type Orchestrator,
  type Run,
  type RunReport,
  type Scheduler,
  type SkillService,
  type SubtaskSpec,
  type TaskStepRecord,
  type ThreadStore,
  type ToolDescriptor,
  type ToolEntry,
  type ToolHandler,
  type Usage,
} from "@teambot/contracts";
import type { Db } from "@teambot/store";
import { createGoalService, type GoalReview, type GoalServiceImpl } from "./goals.ts";
import { t, type Locale } from "./i18n.ts";
import { hashOf, parseStructured } from "./output.ts";
import { createPrompts, type Prompts } from "./prompts.ts";
import type { AgentStatusSources } from "./registry.ts";
import { AnyObject, cutToSize, jsonSchemaOf, Understanding, Verification, withoutLimits } from "./schemas.ts";
import { createTaskStore, isTerminal, LADDER, newState, type PendingDelegation, type Refusal, type StepName, type TaskState, type TurnNote, type TurnOutput } from "./task-store.ts";
import { createThreadStore } from "./threads.ts";
import { createAgentTools, type ClaimResult } from "./tools.ts";

export const TASK_QUEUE = "tasks";
export const TASK_JOB = JOB_KIND.taskRun;

export interface OrchestratorLimits {
  /** Agent turns per task before it fails, whatever the ladder says. */
  maxTurns: number;
  maxSubtasks: number;
  /** Parent chain length; deeper tasks may not delegate. */
  maxDepth: number;
  /** Delegation rounds per task (the second one is for work that came back). */
  maxDelegationRounds: number;
  /** Thread messages passed as context to a chat turn. 0 when the runtime loads thread history itself (the engine does). */
  chatHistory: number;
  /** A running task without a heartbeat for this long is re-enqueued by sweep(). */
  staleMs: number;
  heartbeatMs: number;
  /** How long chat() waits for the turn that a chat answer to a waiting task starts. */
  answerTurnWaitMs: number;
  /**
   * How long a task created in a chat turn holds its own thread posts back for that turn's reply. The reply normally
   * comes first anyway; this only bounds the wait when the turn hangs.
   */
  replyWaitMs: number;
  /** Generations of scheduled follow-ups (a follow-up of a follow-up is 2). */
  maxFollowUpDepth: number;
  /** Scheduled follow-ups per finished task. */
  maxFollowUps: number;
  /** Lost jobs the watchdog replaces per task before the task fails. */
  maxRestarts: number;
  /** Stuck or failed turns per task; one more ends the task as blocked instead of climbing the ladder again. */
  maxStuck: number;
  verifyRole: ModelRole;
  classifyRole: ModelRole;
}

const DEFAULT_LIMITS: OrchestratorLimits = {
  maxTurns: 8,
  maxSubtasks: 8,
  maxDepth: 3,
  maxDelegationRounds: 2,
  chatHistory: 0,
  staleMs: 30 * 60_000,
  heartbeatMs: 20_000,
  answerTurnWaitMs: 30_000,
  replyWaitMs: 10 * 60_000,
  maxFollowUpDepth: 3,
  maxFollowUps: 3,
  maxRestarts: 5,
  maxStuck: 4,
  verifyRole: "cheap",
  classifyRole: "cheap",
};

export interface OrchestratorDeps {
  db: Db;
  events: EventBus;
  registry: AgentRegistry;
  runtime: AgentRuntime;
  scheduler: Scheduler;
  /** Cheap classification and verification. Without it, code-only fallbacks are used. */
  models?: ModelGateway;
  threads?: ThreadStore;
  goals?: GoalServiceImpl;
  /** Recall for classifying new assignments (resource keys need to know the user's sites). Turn recall is the engine's. */
  memory?: Pick<MemoryService, "contextFor">;
  /** Known task types: those the active skills are required for. Without it, the classifier names types freely. */
  skills?: Pick<SkillService, "list">;
  notifier?: Pick<Notifier, "notify">;
  /** allow(): over budget pauses the task; spent(): AgentStatus.spentTodayUsd. */
  budget?: Pick<BudgetService, "allow" | "spent">;
  /** The change ledger: verification sees the changes a task made (status, approval, measurement date, rollback plan). */
  changes?: Pick<ChangeLedger, "list">;
  promptsDir?: string;
  /**
   * Settings.locale (a getter, read when the text is written; a fixed value for tests): the language of what the
   * person reads, such as notifications, engine-written task results and titles, chat system messages and the
   * goal-check routine. Prompts for the agent keep the agent's language (CONTRACT-DECISIONS section 16). Default "nl".
   */
  locale?: Locale | (() => Locale);
  limits?: Partial<OrchestratorLimits>;
  now?: Clock;
}

export interface SubmitOptions {
  /** Skip the cheap classification (subtasks the chief already specified). */
  understanding?: Understanding;
  /**
   * Done-when conditions the assigning agent proposed (task_create). Unlike Assignment.doneWhen they are not taken as
   * given: the classifier rewrites them into conditions the owner can meet within the task.
   */
  proposedDoneWhen?: string[];
  /**
   * The run that creates the task (task_create passes its own). When that run is a chat turn still running, the task's
   * own posts in the thread wait for the turn's reply, so the thread reads in created order with fast models too.
   */
  createdInRun?: string;
}

export interface OrchestratorImpl extends Orchestrator {
  goals: GoalServiceImpl;
  submit(assignment: Assignment, from: "user" | string, opts?: SubmitOptions): Promise<Task>;
  /**
   * Re-enqueues unfinished tasks and starts the watchdog. Call once on startup, before Scheduler.start(): a job from
   * before the restart that runs first would start a turn that the re-enqueued job then runs a second time.
   */
  start(opts?: { watchdogMs?: number }): { recovered: number };
  stop(): void;
  recover(): number;
  /** Watchdog: wakes tasks whose wait is already satisfied, replaces lost jobs and re-enqueues stalled turns. */
  sweep(): number;
  claim(taskId: string, resources: string[]): ClaimResult;
  subtasks(taskId: string): Task[];
  state(taskId: string): TaskState;
  /** Platform tools this package owns (register them in the ToolGate): task_create, task_status, resource_claim, kpi_record. */
  tools(): ToolEntry[];
}

export type { ClaimResult };

class StaleJob extends Error {}

type Step = { kind: "continue" } | { kind: "wait"; key: string } | { kind: "exit" };
const CONTINUE: Step = { kind: "continue" };
const EXIT: Step = { kind: "exit" };
const wait = (key: string): Step => ({ kind: "wait", key });

/** Private wait keys; "task:" is reserved for waitKey.task(id) (the scheduler resolves it to a task). */
const answerKey = (taskId: string, seq: number) => `orch:answer:${taskId}:${seq}`;
const claimKey = (resource: string) => `orch:claim:${resource}`;

const FEEDBACK_LINES = 12;
const TURN_NOTES = 5;
const MAX_REFUSALS = 10;
const ALIVE: ReadonlySet<Job["status"]> = new Set(["queued", "running", "waiting"]);
const ANSWER_STOPS: ReadonlySet<Task["status"]> = new Set(["paused", "blocked", "done", "failed", "cancelled"]);
const ZERO_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 };

const addUsage = (a: Usage, b: Partial<Usage> | undefined): Usage => ({
  inputTokens: a.inputTokens + (b?.inputTokens ?? 0),
  outputTokens: a.outputTokens + (b?.outputTokens ?? 0),
  cachedInputTokens: a.cachedInputTokens + (b?.cachedInputTokens ?? 0),
  costUsd: a.costUsd + (b?.costUsd ?? 0),
});

const firstLine = (text: string, max = 80) => {
  const line = text.trim().split(/\r?\n/)[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

/** A follow-up this close to the measurement date of a change the task made is that measurement (see scheduleFollowUps). */
const MEASURE_MATCH_MS = 3 * 86_400_000;

/** Ids of tool calls and runs ("tcl_…", "run_…"), with a label before them ("callId", "call ids:") and lists of them. */
const RUN_REF_ID = String.raw`\b(?:tcl|run)_[0-9a-z]{8,}\b`;
const RUN_REF_LIST = String.raw`(?:\b(?:call|tool|run)[\s_-]?ids?\b\s*:?\s*)?${RUN_REF_ID}(?:\s*(?:,|&|/|\ben\b|\band\b|\bof\b|\bor\b)\s*${RUN_REF_ID})*`;
const RUN_REFS_IN_PARENS = new RegExp(String.raw`\(\s*${RUN_REF_LIST}\s*\)`, "giu");
const RUN_REFS = new RegExp(RUN_REF_LIST, "giu");

/** A condition without references to tool calls or runs; the text around them is tidied. */
function withoutRunRefs(item: string): string {
  return item
    .replace(RUN_REFS_IN_PARENS, " ")
    .replace(RUN_REFS, " ")
    .replace(/\(\s*[,;:]?\s*\)/g, "")
    .replace(/\(\s*[,;:]?\s*/g, "(")
    .replace(/\s+([,.;:)])/g, "$1")
    .replace(/([,;:])(?=[,;:.)])/g, "")
    .replace(/\s{2,}/g, " ")
    .replace(/[\s,;:]+$/, "")
    .trim();
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const clip = (s: string, max: number) => {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
};

const ASK_USER = LADDER.indexOf("ask-user");
const GENERAL = "general";

/** Lasting refusals in this turn, and whether one of them was refused before (the block did not change). */
type Block = { refused: Refusal[]; repeated: boolean };

/** Word stems of 4+ letters (first 5 characters), so "screenshots" and "screenshot" match. */
const stems = (s: string) =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 4)
    .map((w) => w.slice(0, 5));

const isTaskOutcome = (o: string): o is TaskOutcome => (TaskOutcome.options as readonly string[]).includes(o);

/** What the end of a run means for the task. */
type TurnEnd =
  | { kind: "report"; report: RunReport }
  | { kind: "unstructured"; summary: string }
  | { kind: "error"; reason: string }
  | { kind: "interrupted" }
  | { kind: "stopped" };

function turnEnd(run: Run, loc: Locale): TurnEnd {
  const report = run.report;
  switch (run.status) {
    case "failed":
      return report?.reason === "interrupted" ? { kind: "interrupted" } : { kind: "error", reason: run.error ?? report?.summary ?? t(loc, "ladder.runFailed") };
    case "stopped":
      return report?.outcome === "stuck" ? { kind: "report", report } : { kind: "stopped" };
    case "paused":
      return { kind: "report", report: report ?? { outcome: "paused", summary: run.error ?? "", evidence: [], findings: [], plan: [], subtasks: [], followUps: [], by: "engine" } };
    case "succeeded":
      if (!report || (report.by === "engine" && report.reason === "no-report")) return { kind: "unstructured", summary: report?.summary || run.output || "" };
      return { kind: "report", report };
    default:
      return { kind: "error", reason: t(loc, "ladder.runStillActive", { id: run.id, status: run.status }) };
  }
}

export function createOrchestrator(deps: OrchestratorDeps): OrchestratorImpl {
  const limits: OrchestratorLimits = { ...DEFAULT_LIMITS, ...deps.limits };
  /** Text the person reads (Settings.locale, read when written). */
  const personLocale = (): Locale => (typeof deps.locale === "function" ? deps.locale() : deps.locale) ?? "nl";
  const now = deps.now ?? systemClock;
  const iso = () => nowIso(now);
  const store = createTaskStore(deps.db, now);
  const threads = deps.threads ?? createThreadStore({ db: deps.db, events: deps.events, now });
  const goals =
    deps.goals ??
    createGoalService({ db: deps.db, events: deps.events, scheduler: deps.scheduler, registry: deps.registry, ...(deps.promptsDir ? { promptsDir: deps.promptsDir } : {}), locale: personLocale, now });
  let prompts: Prompts | undefined;
  const p = () => (prompts ??= createPrompts(deps.promptsDir));
  const { registry, events, scheduler, runtime } = deps;

  const listTasks = (filter?: { agentId?: string; status?: Task["status"][]; goalId?: string }) => store.list(filter ?? {});
  const bindable = registry as AgentRegistry & { useStatusSources?: (s: AgentStatusSources) => void };
  bindable.useStatusSources?.({ runtime, tasks: { listTasks }, ...(deps.budget ? { budget: deps.budget } : {}) });

  // ── agent status (computed by the registry from durable state; published here on change) ──
  const lastStatus = new Map<string, string>();
  function publishStatus(agentId: string | undefined): void {
    if (!agentId) return;
    let s: AgentStatus;
    try {
      s = registry.status(agentId);
    } catch {
      return;
    }
    const key = JSON.stringify(s);
    if (lastStatus.get(agentId) === key) return;
    lastStatus.set(agentId, key);
    events.publish({ type: "agent.status", agentId, data: s });
  }
  const STATUS_TRIGGERS = new Set(["run.started", "run.updated", "run.finished", "approval.requested", "approval.resolved", "agent.updated", "agent.removed"]);
  events.subscribe(
    (e) => {
      if (e.type === "agent.removed") return void lastStatus.delete(e.data.agentId);
      publishStatus(e.type === "agent.updated" ? e.data.id : (e.agentId ?? (e.type === "approval.requested" || e.type === "approval.resolved" ? e.data.agentId : undefined)));
    },
    (e) => STATUS_TRIGGERS.has(e.type),
  );

  // ── waiting-approval, derived from approval events that carry the taskId ─────────────
  events.subscribe(
    (e) => {
      if (e.type !== "approval.requested" && e.type !== "approval.resolved") return;
      const taskId = e.data.taskId ?? e.taskId;
      const task = taskId ? store.get(taskId) : undefined;
      if (!task || isTerminal(task)) return;
      const st = store.state(task.id);
      if (e.type === "approval.requested") {
        if (e.data.status !== "pending" || st.pendingApprovals.includes(e.data.id)) return;
        store.saveState({ ...st, pendingApprovals: [...st.pendingApprovals, e.data.id] });
        if (task.status === "running" || task.status === "queued") updateTask(task, { status: "waiting-approval" });
        return;
      }
      const pendingApprovals = st.pendingApprovals.filter((id) => id !== e.data.id);
      if (pendingApprovals.length !== st.pendingApprovals.length) store.saveState({ ...st, pendingApprovals });
      if (pendingApprovals.length === 0 && task.status === "waiting-approval") updateTask(task, { status: "running" });
    },
    (e) => e.type === "approval.requested" || e.type === "approval.resolved",
  );

  // ── helpers ──────────────────────────────────────────────────────────────────────────
  const publishTask = (task: Task, type: "task.created" | "task.updated" = "task.updated") => {
    events.publish({ type, taskId: task.id, agentId: task.ownerAgentId, data: task });
    publishStatus(task.ownerAgentId);
  };

  /** Without a Notifier nobody is told; the Notifier is the only publisher of "notification" events. */
  const notify = (n: NotificationInput) => {
    try {
      deps.notifier?.notify(n);
    } catch (err) {
      events.publish({ type: "system", data: { level: "warn", message: t(personLocale(), "system.notifyFailed", { error: errorText(err) }) } });
    }
  };

  /** Text only the agent reads (its own prompts and feedback). */
  const agentLocale = (agentId: string): Locale => (registry.get(agentId)?.language as Locale | undefined) ?? personLocale();

  const updateTask = (task: Task, patch: Partial<Task>): Task => {
    const cur = store.get(task.id) ?? task;
    const next = store.put(Task.parse({ ...cur, ...patch, updatedAt: iso() }));
    publishTask(next);
    return next;
  };

  /** Adds spend to a task even when its job became stale: Budget.usdPerTask is enforced from Task.usage. */
  const addTaskUsage = (taskId: string, usage: Partial<Usage> | undefined) => {
    const cur = store.get(taskId);
    if (!cur || !usage) return;
    updateTask(cur, { usage: addUsage(cur.usage, usage) });
  };

  const appendToThread = (threadId: string | undefined, m: Omit<Parameters<ThreadStore["append"]>[0], "threadId">) => {
    if (!threadId) return;
    try {
      threads.append({ threadId, ...m });
    } catch (err) {
      events.publish({ type: "system", data: { level: "warn", message: t(personLocale(), "system.threadPostFailed", { error: errorText(err) }) } });
    }
  };

  /** Chat turns still running, by run id: settles once the turn's reply (or failure message) is in its thread. */
  const chatReplies = new Map<string, Promise<void>>();
  /** Thread posts of a task created in a running chat turn, chained behind that turn's reply (in memory only). */
  const postsAfterReply = new Map<string, Promise<void>>();

  const holdPostsBehindReply = (taskId: string, runId: string | undefined) => {
    const turn = runId ? chatReplies.get(runId) : undefined;
    if (!turn) return;
    const reply = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, limits.replyWaitMs);
      timer.unref?.();
      void turn.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    postsAfterReply.set(taskId, reply);
    void reply.then(() => {
      if (postsAfterReply.get(taskId) === reply) postsAfterReply.delete(taskId);
    });
  };

  /** A task's own message in its thread, in created order: after the reply of the chat turn that created the task. */
  const postForTask = (task: Task, m: Omit<Parameters<ThreadStore["append"]>[0], "threadId">) => {
    const before = postsAfterReply.get(task.id);
    if (!before) return appendToThread(task.threadId, m);
    const posted = before.then(() => appendToThread(task.threadId, m));
    postsAfterReply.set(task.id, posted);
    void posted.then(() => {
      if (postsAfterReply.get(task.id) === posted) postsAfterReply.delete(task.id);
    });
  };

  /** Writes from inside a job only while the job is still the task's current one. */
  const guard = (taskId: string, gen: number) => {
    if (store.state(taskId).gen !== gen) throw new StaleJob();
  };

  const jobAlive = (st: TaskState): boolean => {
    const job = st.jobId ? scheduler.getJob(st.jobId) : undefined;
    return job !== undefined && ALIVE.has(job.status);
  };

  const cancelJob = (jobId: string | undefined) => {
    if (!jobId) return;
    const job = scheduler.getJob(jobId);
    if (job && ALIVE.has(job.status)) scheduler.cancel(jobId);
  };

  function enqueue(taskId: string): void {
    const task = store.get(taskId);
    const st = store.state(taskId);
    cancelJob(st.jobId);
    const next: TaskState = { ...st, gen: st.gen + 1, queuedAt: iso() };
    delete next.waitingOn;
    delete next.jobId;
    store.saveState(next);
    const runAt = st.startAt && Date.parse(st.startAt) > now().getTime() ? st.startAt : undefined;
    const job = scheduler.enqueue(TASK_QUEUE, TASK_JOB, { taskId, gen: next.gen }, { ...(runAt ? { runAt } : {}), ...(task ? { agentId: task.ownerAgentId } : {}) });
    const cur = store.state(taskId);
    if (cur.gen === next.gen) store.saveState({ ...cur, jobId: job.id });
  }

  /** Signals a waiting task; when its job is gone (not merely about to park), enqueues a fresh one. */
  function wake(taskId: string, key: string): void {
    if (scheduler.signal(key) > 0) return;
    const task = store.get(taskId);
    const st = store.state(taskId);
    if (!task || isTerminal(task) || (task.status === "paused" && !st.resumeAt) || jobAlive(st)) return;
    enqueue(taskId);
  }

  /** waitKey.task(id) when a task reaches done, failed or cancelled; the parent is re-enqueued if its job is gone. */
  function signalEnded(task: Task): void {
    if (scheduler.signal(waitKey.task(task.id)) > 0 || !task.parentTaskId) return;
    const parent = store.get(task.parentTaskId);
    const pst = store.state(task.parentTaskId);
    if (parent && !isTerminal(parent) && (parent.status !== "paused" || pst.resumeAt) && !jobAlive(pst)) enqueue(parent.id);
  }

  function depthOf(task: Task): number {
    let depth = 0;
    let cur: Task | undefined = task;
    while (cur?.parentTaskId && depth < 20) {
      cur = store.get(cur.parentTaskId);
      depth++;
    }
    return depth;
  }

  function isAncestor(ancestorId: string, task: Task): boolean {
    let cur: Task | undefined = task;
    for (let i = 0; cur?.parentTaskId && i < 20; i++) {
      if (cur.parentTaskId === ancestorId) return true;
      cur = store.get(cur.parentTaskId);
    }
    return false;
  }

  const isLead = (a: AgentDefinition) =>
    registry.teams().some((tm) => tm.leadAgentId === a.id) || registry.list().some((x) => x.reportsTo === a.id && x.id !== a.id);

  const mayContact = (from: AgentDefinition, to: AgentDefinition) => {
    const list = from.access.mayContact.agents;
    return list.includes("*") || list.includes(to.id) || list.includes(to.slug);
  };

  const teamAllows = (from: AgentDefinition, to: AgentDefinition) => {
    if (from.isChiefOfStaff || !from.teamId || !to.teamId || from.teamId === to.teamId) return true;
    return registry.teams().find((tm) => tm.id === to.teamId)?.otherTeams[from.teamId] === "direct";
  };

  const mayHandWork = (from: AgentDefinition, to: AgentDefinition) => mayContact(from, to) && teamAllows(from, to);

  const contactable = (from: AgentDefinition) => registry.list().filter((a) => a.enabled && a.id !== from.id && mayHandWork(from, a));

  /** AgentAccess.tools semantics: "*", exact id, "prefix*", "!" excludes. */
  const hasTool = (a: AgentDefinition, toolId: string) => {
    const match = (pat: string) => pat === "*" || pat === toolId || (pat.length > 1 && pat.endsWith("*") && toolId.startsWith(pat.slice(0, -1)));
    return !a.access.tools.some((x) => x.startsWith("!") && match(x.slice(1))) && a.access.tools.some((x) => !x.startsWith("!") && match(x));
  };

  /** Task types the active skills are required for (their skill is loaded for such a task); undefined without skills. */
  function knownTypes(): { type: string; about: string }[] | undefined {
    if (!deps.skills) return undefined;
    const known = new Map<string, string>();
    for (const s of deps.skills.list()) {
      if (s.status !== "active") continue;
      for (const type of s.requiredForTaskTypes) if (type !== GENERAL && !known.has(type)) known.set(type, firstLine(s.description, 160));
    }
    return [...known].map(([type, about]) => ({ type, about }));
  }

  /** A task type a model chose, in kebab-case; with known types, an unknown one becomes "general". */
  function taskType(raw: string | undefined, known = knownTypes()): string {
    const type = (raw ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (!type) return GENERAL;
    return !known || known.some((k) => k.type === type) ? type : GENERAL;
  }

  /**
   * Deliverables are checked on the result itself (doneWhen, judged by the verify model), not as tool evidence: a
   * requiredEvidence item that is also a deliverable is dropped there.
   */
  function withDeliverables(u: Understanding): Understanding {
    const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
    const extra = u.deliverables.filter((d) => d.trim() && !u.doneWhen.some((x) => same(x, d)));
    return {
      ...u,
      doneWhen: [...u.doneWhen, ...extra].slice(0, 8),
      requiredEvidence: u.requiredEvidence.filter((e) => !u.deliverables.some((d) => same(d, e))),
    };
  }

  function asksToWorkAlone(text: string): boolean {
    return (["nl", "en"] as const).some((loc) => new RegExp(t(loc, "understand.workAlonePattern"), "iu").test(text));
  }

  const measuredLater = (item: string) => (["nl", "en"] as const).some((loc) => new RegExp(t(loc, "understand.laterPattern"), "iu").test(item));

  /**
   * Conditions the owner can meet within the task. Tool call and run ids are cut out (they belong to another turn, and
   * evidence must come from the owner's own calls), and a check that can only happen after the task ends (an effect
   * weeks after a change) moves to `later`: the change ledger measures a change at its measurement date.
   */
  function forTask(u: Understanding): Understanding {
    const later = [...u.later];
    const keep = (items: string[]) =>
      items.flatMap((raw) => {
        const item = withoutRunRefs(raw);
        if (item.length < 3) return [];
        if (measuredLater(item)) {
          if (!later.includes(item)) later.push(item);
          return [];
        }
        return [item];
      });
    const doneWhen = keep(u.doneWhen);
    const requiredEvidence = keep(u.requiredEvidence);
    const deliverables = keep(u.deliverables);
    return { ...u, doneWhen, requiredEvidence, deliverables, later: later.map(withoutRunRefs).filter((x) => x.length >= 3).slice(0, 8) };
  }

  // ── understand ───────────────────────────────────────────────────────────────────────
  /**
   * The task contract of an assignment. Assignment.doneWhen (the person's, or the engine's own tasks) is taken as given;
   * conditions an agent proposed (task_create) are rewritten by the classifier and checked by forTask() like its own.
   */
  async function understand(a: Assignment, owner: AgentDefinition, proposed: string[] = []): Promise<{ u: Understanding; usage?: Usage }> {
    let u = forTask(
      Understanding.parse({
        title: firstLine(a.text) || t(personLocale(), "task.untitled"),
        type: a.type ?? "general",
        doneWhen: proposed.slice(0, 8),
        workAlone: asksToWorkAlone(a.text),
      }),
    );
    let usage: Usage | undefined;
    if (deps.models) {
      let memory: string[] = [];
      if (deps.memory) {
        try {
          memory = await deps.memory.contextFor(owner, a.text, { maxTokens: 600 });
        } catch (err) {
          events.publish({ type: "system", data: { level: "warn", message: t(personLocale(), "system.classifyRecallFailed", { error: errorText(err) }) } });
        }
      }
      try {
        const known = knownTypes();
        // The known types are listed in the prompt, not as an enum: the gateway checks the answer against the schema, so
        // an unknown type (or one condition too many) would void the whole contract instead of falling back to "general".
        const schema = withoutLimits(jsonSchemaOf(Understanding));
        const types = known?.map((k) => `- \`${k.type}\`: ${k.about}`).join("\n");
        const res = await deps.models.generate({
          role: limits.classifyRole,
          system: p().render("understand", { language: owner.language, memory: memory.join("\n\n") || "-", types: types || "-" }),
          messages: [{ role: "user", parts: [{ type: "text", text: proposed.length ? `${a.text}\n\n${p().render("understand-proposed", { conditions: proposed.map((c) => `- ${c}`).join("\n") })}` : a.text }] }],
          responseSchema: schema,
          temperature: 0,
          agentId: owner.id,
        });
        usage = res.usage;
        const parsed = Understanding.safeParse(cutToSize(res.json ?? parseStructured(res.text, AnyObject)));
        if (parsed.success) u = withDeliverables(forTask({ ...parsed.data, type: taskType(parsed.data.type, known) }));
      } catch (err) {
        events.publish({ type: "system", data: { level: "warn", message: t(personLocale(), "system.classifyFailed", { error: errorText(err) }) } });
      }
    }
    return {
      u: { ...u, ...(a.type ? { type: a.type } : {}), ...(a.doneWhen?.length ? { doneWhen: a.doneWhen } : {}) },
      ...(usage ? { usage } : {}),
    };
  }

  /** Goal reviews are understood in code: the goal says what to check. */
  function goalReviewUnderstanding(goalId: string, owner: AgentDefinition): Understanding | undefined {
    const goal = goals.get(goalId);
    if (!goal) return undefined;
    return Understanding.parse({ title: t(personLocale(), "goalReview.title", { title: goal.title }).slice(0, 120), type: "goal-review" });
  }

  // ── creating tasks ───────────────────────────────────────────────────────────────────
  interface NewTask {
    a: Assignment;
    owner: AgentDefinition;
    from: string;
    u: Understanding;
    usage?: Usage | undefined;
    state?: Partial<TaskState>;
  }

  /** Inserts the task, its state and its "understand" step; the caller publishes and enqueues after its transaction. */
  function insertTask(n: NewTask): Task {
    const at = iso();
    const task = store.put(
      Task.parse({
        id: newId("tsk"),
        title: n.u.title,
        goal: n.a.text,
        context: n.a.attachments.map((f) => `- ${f.name}: ${f.path}`).join("\n"),
        type: n.u.type,
        doneWhen: n.u.doneWhen,
        requiredEvidence: n.u.requiredEvidence,
        ownerAgentId: n.owner.id,
        createdBy: n.from,
        ...(n.a.parentTaskId ? { parentTaskId: n.a.parentTaskId } : {}),
        ...(n.a.goalId ? { goalId: n.a.goalId } : {}),
        ...(n.a.threadId ? { threadId: n.a.threadId } : {}),
        ...(n.a.routineId ? { routineId: n.a.routineId } : {}),
        priority: n.a.priority ?? "normal",
        budget: n.a.budget ?? {},
        ...(n.a.deadline ? { deadline: n.a.deadline } : {}),
        ...(n.state?.startAt ? { startAt: n.state.startAt } : {}),
        status: "queued",
        step: "research",
        claims: [...new Set(n.u.resources.map(normalizeResourceKey))],
        usage: addUsage(ZERO_USAGE, n.usage),
        createdAt: at,
        updatedAt: at,
      }),
    );
    store.saveState({ ...newState(task.id), ...n.state, understanding: n.u });
    store.recordStep(task.id, "understand", n.u);
    return task;
  }

  const announce = (task: Task) => {
    publishTask(task, "task.created");
    enqueue(task.id);
  };

  async function submit(input: Assignment, from: "user" | string, opts: SubmitOptions = {}): Promise<Task> {
    const a = Assignment.parse(input);
    if (a.parentTaskId) {
      const parent = store.get(a.parentTaskId);
      if (!parent) throw new ServiceError("task-not-found", 404, `unknown parent task ${a.parentTaskId}`);
      if (isTerminal(parent)) throw new ServiceError("task-not-active", 409, `parent task ${a.parentTaskId} is not active`);
    }
    if (a.threadId && !threads.get(a.threadId)) throw new ServiceError("thread-not-found", 404, `unknown thread ${a.threadId}`);
    const owner = a.toAgentId ? registry.get(a.toAgentId) : registry.chiefOfStaff();
    if (!owner) throw new ServiceError(a.toAgentId ? "agent-not-found" : "no-chief-of-staff", 404, t(personLocale(), "task.noAgent"));
    if (!owner.enabled) throw new ServiceError("agent-disabled", 409, t(personLocale(), "task.noAgent"));
    const review = a.type === "goal-review" && a.goalId ? goalReviewUnderstanding(a.goalId, owner) : undefined;
    const { u, usage } = opts.understanding ? { u: opts.understanding, usage: undefined } : review ? { u: review, usage: undefined } : await understand(a, owner, opts.proposedDoneWhen);
    const task = store.tx(() => insertTask({ a, owner, from, u, usage }));
    if (a.threadId) holdPostsBehindReply(task.id, opts.createdInRun);
    announce(task);
    return task;
  }

  // ── claims ───────────────────────────────────────────────────────────────────────────
  function acquire(task: Task, resources: string[]): ClaimResult {
    return store.tx(() => {
      const take: string[] = [];
      for (const r of resources) {
        const h = store.claimHolder(r);
        if (!h || h.taskId === task.id) {
          if (!h) take.push(r);
          continue;
        }
        const holder = store.get(h.taskId);
        if (!holder || isTerminal(holder)) take.push(r);
        else if (!isAncestor(h.taskId, task)) return { ok: false as const, resource: r, heldByTaskId: h.taskId, heldByAgentId: h.agentId };
      }
      for (const r of take) store.insertClaim({ resource: r, taskId: task.id, agentId: task.ownerAgentId, at: iso() });
      return { ok: true as const };
    });
  }

  /** Frees a task's claims (it ended, was paused or waits for the person); tasks blocked on them continue. */
  function releaseClaims(taskId: string): void {
    for (const r of store.releaseClaims(taskId)) {
      const key = claimKey(r);
      if (store.waitingOn(key).length > 0) scheduler.signal(key);
    }
  }

  // ── context for a turn ───────────────────────────────────────────────────────────────
  function canDelegate(owner: AgentDefinition, task: Task, st: TaskState): boolean {
    if (st.understanding?.workAlone) return false;
    if (task.type === "consult") return false;
    if (depthOf(task) >= limits.maxDepth) return false;
    if (st.delegationRounds >= limits.maxDelegationRounds) return false;
    return owner.isChiefOfStaff || owner.autonomy === 3 || isLead(owner);
  }

  const delegateTargets = (owner: AgentDefinition) =>
    contactable(owner).filter((a) => owner.isChiefOfStaff || owner.autonomy === 3 || a.reportsTo === owner.id || (owner.teamId !== undefined && a.teamId === owner.teamId));

  function buildContext(task: Task, owner: AgentDefinition, st: TaskState, goalReview?: GoalReview): string[] {
    const delegate = canDelegate(owner, task, st);
    const roster = (delegate ? delegateTargets(owner) : contactable(owner)).map((a) => `- ${a.slug} (${a.name}): ${a.role}${a.description ? ` — ${a.description}` : ""}`).join("\n") || "-";
    const parent = task.parentTaskId ? store.get(task.parentTaskId) : undefined;
    const ctx: string[] = [
      p().render("task-contract", {
        id: task.id,
        title: task.title,
        goal: task.goal,
        type: task.type,
        context: task.context || "-",
        doneWhen: task.doneWhen.map((d) => `- ${d}`).join("\n") || "-",
        requiredEvidence: task.requiredEvidence.map((d) => `- ${d}`).join("\n") || "-",
        deadline: task.deadline ?? "-",
        budget: task.budget.usdPerTask !== undefined ? `${task.budget.usdPerTask} USD (${store.treeCost(task.id).toFixed(4)} USD spent)` : "-",
        claims: task.claims.join(", ") || "-",
        parent: parent ? `${parent.title} (${parent.id})` : "-",
        priority: task.priority,
      }),
      p().render(owner.isChiefOfStaff ? "chief-of-staff" : "specialist", {
        roster,
        delegation: delegate ? "yes" : "no",
        workAlone: st.understanding?.workAlone ? "yes" : "no",
        language: owner.language,
      }),
      p().render("turn-report", { delegation: delegate ? "yes" : "no", types: [...(knownTypes()?.map((k) => k.type) ?? []), GENERAL].map((k) => `\`${k}\``).join(", ") }),
    ];
    if (st.understanding?.later.length) ctx.push(p().render("measured-later", { items: st.understanding.later.map((x) => `- ${x}`).join("\n") }));
    if (goalReview) ctx.push(p().render("goal-review-context", { review: JSON.stringify(goalReview, null, 2) }));
    if (st.turns.length) ctx.push(p().render("earlier-turns", { count: st.turns.at(-1)?.turn ?? st.turns.length, turns: st.turns.map(renderTurn).join("\n") }));
    if (st.refused.length) ctx.push(p().render("refused-tools", { tools: st.refused.map((r) => `- ${r.toolId}: ${r.error || r.by}`).join("\n") }));
    ctx.push(...st.feedback);
    return ctx;
  }

  // ── delegation ───────────────────────────────────────────────────────────────────────
  function checkDelegation(owner: AgentDefinition, task: Task, st: TaskState, specs: SubtaskSpec[]): { errors: string[]; resolved: (SubtaskSpec & { agentId: string })[] } {
    const errors: string[] = [];
    const resolved: (SubtaskSpec & { agentId: string })[] = [];
    if (!canDelegate(owner, task, st)) {
      errors.push(st.understanding?.workAlone ? "This task must be done without colleagues (work alone)." : "You may not delegate this task; do it yourself or report that you are stuck.");
      return { errors, resolved };
    }
    if (specs.length === 0) errors.push("outcome is delegate but no subtasks were given");
    if (specs.length > limits.maxSubtasks) errors.push(`at most ${limits.maxSubtasks} subtasks per round`);
    const allowed = new Set(delegateTargets(owner).map((a) => a.id));
    const claimed = new Map<string, string>();
    for (const spec of specs) {
      const agent = registry.get(spec.agent);
      if (!agent) errors.push(`unknown agent "${spec.agent}"`);
      else if (!agent.enabled) errors.push(`agent "${agent.slug}" is disabled`);
      else if (agent.id === owner.id) errors.push(`do not delegate "${spec.title}" to yourself; do it in this task`);
      else if (!allowed.has(agent.id)) errors.push(`you may not hand work to "${agent.slug}"`);
      else resolved.push({ ...spec, agentId: agent.id });
      for (const c of spec.claims.map(normalizeResourceKey)) {
        const other = claimed.get(c);
        if (other !== undefined && other !== spec.title) errors.push(`"${spec.title}" and "${other}" both change ${c}; give it to one of them`);
        claimed.set(c, spec.title);
      }
    }
    return { errors, resolved };
  }

  /**
   * Creates the children of a pending delegation. Each child is inserted in one transaction with the parent's record
   * of it, so a crash between two children neither loses nor doubles one; the next run continues at the next slot.
   */
  function createChildren(task: Task, gen: number, d: PendingDelegation): TaskState {
    const created: Task[] = [];
    const slots = store
      .state(task.id)
      .subtaskIds.map((id) => store.state(id).origin)
      .filter((o) => o?.round === d.round)
      .map((o) => o?.index ?? -1);
    for (let index = Math.max(-1, ...slots) + 1; index < d.specs.length; index++) {
      const spec = d.specs[index];
      const agent = spec ? registry.get(spec.agentId) : undefined;
      if (!spec || !agent) continue;
      const child = store.tx(() => {
        guard(task.id, gen);
        const c = insertTask({
          a: Assignment.parse({
            text: spec.context ? `${spec.goal}\n\n${spec.context}` : spec.goal,
            toAgentId: agent.id,
            ...(task.goalId ? { goalId: task.goalId } : {}),
            ...(task.threadId ? { threadId: task.threadId } : {}),
            parentTaskId: task.id,
            priority: task.priority,
            ...(d.budgetEach !== undefined ? { budget: { usdPerTask: d.budgetEach } } : {}),
            ...(task.deadline ? { deadline: task.deadline } : {}),
          }),
          owner: agent,
          from: task.ownerAgentId,
          u: forTask(
            Understanding.parse({
              title: spec.title.slice(0, 120),
              type: taskType(spec.type),
              doneWhen: spec.doneWhen.slice(0, 8),
              requiredEvidence: spec.requiredEvidence.slice(0, 8),
              workAlone: !isLead(agent),
              resources: spec.claims.slice(0, 10),
            }),
          ),
          state: { origin: { parentTaskId: task.id, round: d.round, index } },
        });
        const pst = store.state(task.id);
        store.saveState({ ...pst, subtaskIds: [...pst.subtaskIds, c.id] });
        return c;
      });
      created.push(child);
    }
    const next: TaskState = { ...store.state(task.id) };
    delete next.delegation;
    store.saveState(next);
    for (const c of created) announce(c);
    return next;
  }

  function pickColleague(owner: AgentDefinition): AgentDefinition | undefined {
    const options = contactable(owner);
    const byId = (id?: string) => (id ? options.find((a) => a.id === id) : undefined);
    return byId(owner.reportsTo) ?? options.find((a) => a.isChiefOfStaff) ?? (owner.isChiefOfStaff ? undefined : options[0]);
  }

  // ── finishing ────────────────────────────────────────────────────────────────────────
  function finish(task: Task, st: TaskState, outcome: TaskOutcome, summary: string, evidence: Evidence[] = [], followUps: { title: string; at?: string }[] = []): Step {
    guard(task.id, st.gen);
    const done = updateTask(task, {
      status: outcome === "failed" ? "failed" : "done",
      step: "report",
      result: { outcome, summary, evidence, followUps },
    });
    store.recordStep(task.id, "report", done.result, st.output?.runId);
    store.saveState({ ...store.state(task.id), feedback: [], pendingApprovals: [] });
    releaseClaims(task.id);
    signalEnded(done);
    // Subtasks report to their parent, not to the person; routines report their own results (quiet when nothing).
    if (!task.parentTaskId) postForTask(task, { role: "agent", agentId: task.ownerAgentId, text: summary, cards: [{ type: "task-result", data: { taskId: task.id, outcome } }] });
    if (!task.parentTaskId && !task.routineId) {
      const map = {
        "needs-decision": { key: "notify.needsDecision", reason: "needs-you", priority: "high" },
        failed: { key: "notify.taskFailed", reason: "needs-you", priority: "normal" },
        partially: { key: "notify.taskPartial", reason: "important-change", priority: "normal" },
        succeeded: { key: "notify.taskDone", reason: "summary", priority: "low" },
        "nothing-needed": { key: "notify.taskNothingNeeded", reason: "summary", priority: "low" },
      } as const;
      const n = map[outcome];
      notify({ title: t(personLocale(), n.key, { title: task.title }), body: summary, priority: n.priority, reason: n.reason, link: `/tasks/${task.id}` });
    }
    scheduleFollowUps(done, st);
    return EXIT;
  }

  /** Follow-ups with a time become check tasks for the same agent, enqueued to start at that time. */
  /**
   * The change ledger's measurement that a follow-up at `at` would repeat: a change this task (or a subtask) carried out
   * whose measureAt is within MEASURE_MATCH_MS of it. The ledger measures it then; a check task would do it twice.
   */
  function ledgerMeasurement(task: Task, at: string): ChangeRecord | undefined {
    if (!deps.changes) return undefined;
    const tasks = new Set([task.id, ...store.children(task.id).map((c) => c.id)]);
    const ms = Date.parse(at);
    return deps.changes
      .list({ status: ["applied", "measuring"] })
      .find((c) => c.taskId !== undefined && tasks.has(c.taskId) && c.measureAt !== undefined && Math.abs(Date.parse(c.measureAt) - ms) <= MEASURE_MATCH_MS);
  }

  function scheduleFollowUps(task: Task, st: TaskState): void {
    if (task.status !== "done" || task.routineId || st.followUpDepth >= limits.maxFollowUpDepth) return;
    const owner = registry.get(task.ownerAgentId);
    if (!owner?.enabled || !task.result) return;
    const due = task.result.followUps
      .filter((f) => f.at !== undefined && Date.parse(f.at) > now().getTime())
      .slice(0, limits.maxFollowUps);
    for (const f of due) {
      const startAt = new Date(Date.parse(f.at as string)).toISOString();
      const measured = ledgerMeasurement(task, startAt);
      if (measured) {
        store.recordStep(task.id, "follow-up", { skipped: "measured-by-ledger", title: f.title, at: startAt, changeId: measured.id, measureAt: measured.measureAt });
        continue;
      }
      const child = store.tx(() =>
        insertTask({
          a: Assignment.parse({
            text: p().render("follow-up", { title: f.title, previousTitle: task.title, previousId: task.id, summary: task.result?.summary ?? "" }, personLocale()),
            toAgentId: owner.id,
            ...(task.goalId ? { goalId: task.goalId } : {}),
            ...(task.threadId ? { threadId: task.threadId } : {}),
            priority: task.priority,
          }),
          owner,
          from: owner.id,
          u: Understanding.parse({ title: f.title.slice(0, 120) || t(personLocale(), "task.untitled"), type: task.type, workAlone: st.understanding?.workAlone ?? false, resources: task.claims }),
          state: { startAt, followUpDepth: st.followUpDepth + 1 },
        }),
      );
      store.recordStep(task.id, "follow-up", { taskId: child.id, at: startAt });
      announce(child);
    }
  }

  function askUser(task: Task, st: TaskState, question: { text: string; options: string[] }): Step {
    guard(task.id, st.gen);
    const owner = registry.get(task.ownerAgentId);
    const loc = personLocale();
    if (owner && !owner.access.mayContact.user) return finish(task, st, "failed", t(loc, "task.noUserContact", { reason: st.lastFailure ?? question.text }));
    const seq = st.questionSeq + 1;
    const next: TaskState = { ...st, question, questionSeq: seq };
    delete next.answer;
    store.saveState(next);
    updateTask(task, { status: "waiting-user" });
    releaseClaims(task.id);
    const options = question.options.length ? `\n${question.options.map((o) => `- ${o}`).join("\n")}` : "";
    postForTask(task, { role: "agent", agentId: task.ownerAgentId, text: `${question.text}${options}`, cards: [{ type: "task-question", data: { taskId: task.id, options: question.options } }] });
    notify({ title: t(loc, "notify.question", { title: task.title }), body: question.text, priority: "high", reason: "needs-you", link: `/tasks/${task.id}` });
    return wait(answerKey(task.id, seq));
  }

  const refusedText = (loc: Locale, refused: Refusal[]) =>
    refused.length ? t(loc, "task.refusedTools", { tools: refused.map((r) => `${r.toolId} (${t(loc, `refusedBy.${r.by}`)})`).join(", ") }) : "";

  /** Ends a task that cannot get further on its own, with the reason and what was refused. */
  function endBlocked(task: Task, st: TaskState, reason: string): Step {
    const loc = personLocale();
    const summary = [t(loc, "task.blocked", { turns: st.attempts, reason }), refusedText(loc, st.refused)].filter(Boolean).join("\n\n");
    return finish(task, st, "failed", summary);
  }

  /**
   * Stuck ladder: retry -> other approach -> ask a colleague -> ask the user -> blocked. A lasting refusal (policy, the
   * person, a missing login) goes straight to the person: another try or a colleague cannot lift it. The ladder never
   * starts over; the same refusal after the person's answer, or more than limits.maxStuck stuck turns, ends the task
   * as blocked with the reason.
   */
  function climb(task: Task, owner: AgentDefinition, st: TaskState, reason: string, question?: string, block?: Block): Step {
    guard(task.id, st.gen);
    const loc = personLocale();
    const stuck = st.stuck + 1;
    if (stuck > limits.maxStuck || (block?.repeated && st.blockAsked)) return endBlocked(task, { ...st, stuck, lastFailure: reason }, reason);
    const at = block ? Math.max(st.ladder, ASK_USER) : st.ladder;
    let rung = LADDER[at];
    let next: TaskState = { ...st, stuck, ladder: at + 1, lastFailure: reason };
    const lightweight = task.type === "consult";
    if (rung === "ask-colleague") {
      const colleague = lightweight || st.attempts >= limits.maxTurns ? undefined : pickColleague(owner);
      if (colleague) {
        store.recordStep(task.id, "ladder:ask-colleague", { reason, colleague: colleague.slug });
        const consult = store.tx(() => {
          guard(task.id, st.gen);
          const c = insertTask({
            a: Assignment.parse({
              text: p().render("ladder-consult", { title: task.title, goal: task.goal, reason, asker: owner.name }, loc),
              toAgentId: colleague.id,
              parentTaskId: task.id,
            }),
            owner: colleague,
            from: owner.id,
            u: Understanding.parse({ title: t(loc, "consult.title", { title: task.title }).slice(0, 120), type: "consult", workAlone: true }),
          });
          store.saveState({ ...next, consultTaskId: c.id });
          return c;
        });
        announce(consult);
        return CONTINUE;
      }
      rung = "ask-user";
      next = { ...next, ladder: next.ladder + 1 };
    }
    if (rung === "ask-user" && lightweight) rung = undefined;
    if (rung) store.recordStep(task.id, `ladder:${rung}`, { reason, ...(block ? { refused: block.refused.map((r) => r.toolId) } : {}) });
    if (rung === "retry" || rung === "other-approach") {
      store.saveState({ ...next, feedback: [...next.feedback, p().render(rung === "retry" ? "ladder-retry" : "ladder-other-approach", { reason })].slice(-FEEDBACK_LINES) });
      return CONTINUE;
    }
    if (rung === "ask-user") {
      if (block) next = { ...next, blockAsked: true };
      store.saveState(next);
      const text = [question ?? reason, block ? refusedText(loc, block.refused) : ""].filter(Boolean).join("\n\n");
      return askUser(task, next, { text, options: [] });
    }
    return endBlocked(task, next, reason);
  }

  const renderTurn = (n: TurnNote) =>
    [
      `- Turn ${n.turn} (${n.result}): ${n.summary || "-"}`,
      ...(n.findings.length ? [`  Found: ${n.findings.join("; ")}`] : []),
      ...(n.tools.length ? [`  Tools called: ${n.tools.join(", ")}`] : []),
    ].join("\n");

  /** Records what a finished turn did (TaskState.turns and .refused) and returns its lasting refusals. */
  function noteTurn(taskId: string, run: Run | undefined, failure: string | undefined): Block | undefined {
    const st = store.state(taskId);
    const toolOf = new Map<string, string>();
    const tools: string[] = [];
    const refused: Refusal[] = [];
    for (const e of run ? events.forRun(run.id) : []) {
      if (e.type === "run.tool.call") {
        toolOf.set(e.data.id, e.data.toolId);
        if (!tools.includes(e.data.toolId)) tools.push(e.data.toolId);
      } else if (e.type === "run.tool.result" && e.data.blockedBy) {
        const toolId = toolOf.get(e.data.callId);
        if (toolId && !refused.some((r) => r.toolId === toolId)) refused.push({ toolId, by: e.data.blockedBy, error: clip(e.data.error ?? "", 200) });
      } else if (e.type === "approval.resolved" && e.data.status === "denied" && e.data.kind === "tool-call") {
        // A refusal through callWithApproval is not traced as a tool result; the decided approval is.
        const toolId = e.data.payload.toolId;
        if (typeof toolId === "string" && !refused.some((r) => r.toolId === toolId)) refused.push({ toolId, by: "person", error: "the person denied this call" });
      }
    }
    const report = run?.report;
    const note: TurnNote = {
      turn: st.attempts,
      result: report?.outcome ?? (run?.status === "succeeded" ? "no-report" : "error"),
      summary: clip(report?.summary || run?.error || failure || run?.output || "", 400),
      findings: (report?.findings ?? []).slice(0, 6).map((f) => clip(f, 200)),
      tools: tools.slice(0, 20),
    };
    const known = new Set(st.refused.map((r) => r.toolId));
    store.saveState({ ...st, turns: [...st.turns, note].slice(-TURN_NOTES), refused: [...st.refused, ...refused.filter((r) => !known.has(r.toolId))].slice(-MAX_REFUSALS) });
    return refused.length ? { refused, repeated: refused.some((r) => known.has(r.toolId)) } : undefined;
  }

  function pauseTask(task: Task, st: TaskState, n: NotificationInput | undefined, resumeAt?: string): Step {
    guard(task.id, st.gen);
    updateTask(task, { status: "paused" });
    const next: TaskState = { ...store.state(task.id) };
    if (resumeAt) next.resumeAt = resumeAt;
    else delete next.resumeAt;
    store.saveState(next);
    releaseClaims(task.id);
    if (n) notify(n);
    return resumeAt ? wait(waitKey.timer(resumeAt)) : EXIT;
  }

  // ── steps ────────────────────────────────────────────────────────────────────────────
  function goalReviewStep(task: Task, st: TaskState): { step: Step } | { review: GoalReview } {
    const loc = personLocale();
    const goal = task.goalId ? goals.get(task.goalId) : undefined;
    const review = goal ? goals.review(goal.id) : undefined;
    if (!goal || !review || goal.status !== "active") return { step: finish(task, st, "nothing-needed", t(loc, "goalReview.inactive")) };
    if (review.status === "off-track") {
      goals.noteReview(goal.id, review.status);
      return { review };
    }
    store.recordStep(task.id, "research", review);
    const { noDataStreak, noticeDue } = goals.noteReview(goal.id, review.status);
    if (noticeDue) {
      notify({
        title: t(loc, "notify.goalNoData", { title: goal.title }),
        body: t(loc, "notify.goalNoDataBody", { count: noDataStreak }),
        priority: "normal",
        reason: "needs-you",
        link: `/goals/${goal.id}`,
      });
    }
    const kpis = review.kpis.map((k) => `${k.name} ${k.current ?? "?"}/${k.target}`).join(", ") || "-";
    return { step: finish(task, st, "nothing-needed", t(loc, "goalReview.summary", { status: t(loc, `goalStatus.${review.status}`), kpis })) };
  }

  async function workStep(task: Task, st: TaskState, ctl: JobControl): Promise<Step> {
    const owner = registry.get(task.ownerAgentId);
    const loc = personLocale();
    if (!owner || !owner.enabled) return finish(task, st, "failed", t(loc, "task.noAgent"));

    if (task.status === "waiting-user") {
      if (st.answer === undefined) return wait(answerKey(task.id, st.questionSeq));
      const fb = p().render("ladder-user-answer", { question: st.question?.text ?? "", answer: st.answer || "-" });
      // The person's answer always gets at least one more turn, even when the question came on the last one. The ladder
      // does not start over: when the agent is stuck again, the next rung is the person again (or the end).
      const next: TaskState = { ...st, ladder: Math.min(st.ladder, ASK_USER), attempts: Math.min(st.attempts, limits.maxTurns - 1), feedback: [...st.feedback, fb].slice(-FEEDBACK_LINES) };
      delete next.answer;
      delete next.question;
      store.saveState(next);
      updateTask(task, { status: "running" });
      return CONTINUE;
    }

    if (st.consultTaskId) {
      const consult = store.get(st.consultTaskId);
      if (consult && !isTerminal(consult)) return wait(waitKey.task(consult.id));
      const advice = consult?.result?.summary ?? "";
      const next: TaskState = {
        ...st,
        feedback: [...st.feedback, p().render("ladder-user-answer", { question: t(loc, "consult.title", { title: task.title }), answer: advice || "-" })].slice(-FEEDBACK_LINES),
      };
      delete next.consultTaskId;
      store.saveState(next);
      return CONTINUE;
    }

    const claim = acquire(task, task.claims);
    if (!claim.ok) {
      if (task.status !== "blocked") updateTask(task, { status: "blocked" });
      store.recordStep(task.id, "research", { blockedOn: claim.resource, heldBy: claim.heldByTaskId });
      return wait(claimKey(claim.resource));
    }

    if (deps.budget && !deps.budget.allow(owner.id)) {
      return pauseTask(task, st, { title: t(loc, "notify.overBudget", { title: task.title }), body: t(loc, "notify.agentBudgetBody", { agent: owner.name }), priority: "high", reason: "needs-you", link: `/tasks/${task.id}` });
    }
    const limit = task.budget.usdPerTask;
    if (limit !== undefined) {
      const spent = store.treeCost(task.id);
      if (spent >= limit) {
        return pauseTask(task, st, {
          title: t(loc, "notify.overBudget", { title: task.title }),
          body: t(loc, "notify.taskBudgetBody", { spent: spent.toFixed(2), limit: limit.toFixed(2) }),
          priority: "high",
          reason: "needs-you",
          link: `/tasks/${task.id}`,
        });
      }
    }

    let goalReview: GoalReview | undefined;
    if (task.type === "goal-review" && task.goalId) {
      const r = goalReviewStep(task, st);
      if ("step" in r) return r.step;
      goalReview = r.review;
    }

    if (st.attempts >= limits.maxTurns) return endBlocked(task, st, st.lastFailure ?? t(loc, "task.turnLimit"));

    task = updateTask(task, { status: "running", step: task.step === "plan" ? "plan" : "research" });
    const context = buildContext(task, owner, st, goalReview);
    guard(task.id, st.gen);
    // Approvals belong to a run: those of an earlier, interrupted run no longer hold this task.
    st = store.saveState({ ...store.state(task.id), attempts: st.attempts + 1, heartbeatAt: iso(), pendingApprovals: [] });
    let started: { run: Run; done: Promise<Run> };
    try {
      started = runtime.start({ agent: owner, input: task.goal, task, context, signal: ctl.signal });
    } catch (err) {
      return climb(task, owner, store.state(task.id), errorText(err));
    }
    st = store.saveState({ ...store.state(task.id), currentRunId: started.run.id });
    const beat = setInterval(() => {
      ctl.heartbeat();
      const cur = store.state(task.id);
      if (cur.gen === st.gen) store.saveState({ ...cur, heartbeatAt: iso() });
    }, limits.heartbeatMs);
    let run: Run | undefined;
    let failure: string | undefined;
    try {
      run = await started.done;
    } catch (err) {
      failure = errorText(err);
    } finally {
      clearInterval(beat);
    }
    addTaskUsage(task.id, run?.usage);
    if (ctl.signal.aborted) throw ctl.signal.reason ?? new Error("job aborted");
    guard(task.id, st.gen);
    task = store.get(task.id) ?? task;
    const block = noteTurn(task.id, run, failure);
    st = store.state(task.id);
    if (!run) return climb(task, owner, st, failure ?? t(personLocale(), "ladder.runFailed"));
    return afterTurn(task, owner, st, run, block);
  }

  function afterTurn(task: Task, owner: AgentDefinition, st: TaskState, run: Run, block: Block | undefined): Step {
    const end = turnEnd(run, personLocale());
    switch (end.kind) {
      case "interrupted":
        store.recordStep(task.id, "research", { interrupted: true }, run.id);
        return CONTINUE;
      case "error":
        return climb(task, owner, st, end.reason, undefined, block);
      case "stopped":
        // Stopped by the person (not through pause or cancel): the task waits for them instead of re-planning.
        store.recordStep(task.id, "research", { stopped: true }, run.id);
        return pauseTask(task, st, undefined);
      case "unstructured": {
        const output: TurnOutput = { outcome: "partially", summary: end.summary, evidence: [], followUps: [], runId: run.id };
        store.recordStep(task.id, "research", { unstructured: true, summary: end.summary }, run.id);
        store.saveState({ ...st, output, unstructured: true, ladder: 0, feedback: [] });
        updateTask(task, { step: "verify" });
        return CONTINUE;
      }
      case "report":
        return afterReport(task, owner, st, run, end.report, block);
    }
  }

  function afterReport(task: Task, owner: AgentDefinition, st: TaskState, run: Run, report: RunReport, block: Block | undefined): Step {
    const loc = personLocale();
    const fingerprint = hashOf(JSON.stringify([report.outcome, report.summary, report.subtasks.map((s) => [s.agent, s.goal]), report.question?.text ?? ""]));
    // A repeated final answer goes to verify (which grades it); a repeated delegation or question is a loop.
    if ((report.outcome === "delegate" || report.outcome === "ask-user") && st.seen.includes(fingerprint)) return climb(task, owner, st, t(personLocale(), "ladder.repeated"));
    st = store.saveState({ ...st, seen: [...st.seen, fingerprint].slice(-10) });
    store.recordStep(task.id, "research", { findings: report.findings, evidence: report.evidence }, run.id);
    store.recordStep(task.id, "plan", { outcome: report.outcome, plan: report.plan, subtasks: report.subtasks, summary: report.summary }, run.id);

    switch (report.outcome) {
      case "stuck":
        return climb(task, owner, st, report.summary || t(personLocale(), "ladder.stuck"), report.question?.text, block);
      case "ask-user":
        return askUser(task, store.saveState({ ...st, feedback: [] }), report.question ?? { text: report.summary, options: [] });
      case "paused": {
        const retryAt = report.retryAt && Date.parse(report.retryAt) > now().getTime() ? new Date(Date.parse(report.retryAt)).toISOString() : undefined;
        const body = report.summary || run.error || (report.reason ? t(personLocale(), `runReason.${report.reason}`) : "") || task.goal;
        return retryAt
          ? pauseTask(task, st, { title: t(loc, "notify.pausedUntil", { title: task.title, at: retryAt }), body, priority: "low", reason: "summary", link: `/tasks/${task.id}` }, retryAt)
          : pauseTask(task, st, { title: t(loc, "notify.paused", { title: task.title }), body, priority: "high", reason: "needs-you", link: `/tasks/${task.id}` });
      }
      case "delegate": {
        const { errors, resolved } = checkDelegation(owner, task, st, report.subtasks);
        if (errors.length) {
          store.recordStep(task.id, "delegate", { refused: errors }, run.id);
          store.saveState({ ...st, feedback: [...st.feedback, p().render("delegation-refused", { errors: errors.map((e) => `- ${e}`).join("\n") })].slice(-FEEDBACK_LINES) });
          return CONTINUE;
        }
        const limit = task.budget.usdPerTask;
        const budgetEach = limit !== undefined ? Math.max(0, limit - store.treeCost(task.id)) / (resolved.length + 1) : undefined;
        const round = st.delegationRounds + 1;
        store.saveState({
          ...st,
          delegationRounds: round,
          feedback: [],
          delegation: { round, runId: run.id, specs: resolved, ...(budgetEach !== undefined ? { budgetEach } : {}) },
        });
        updateTask(task, { step: "delegate" });
        return CONTINUE;
      }
      default: {
        const outcome = isTaskOutcome(report.outcome) ? report.outcome : "partially";
        const output: TurnOutput = { outcome, summary: report.summary, evidence: report.evidence, followUps: report.followUps, runId: run.id };
        store.saveState({ ...st, output, ladder: 0, feedback: [], unstructured: false });
        updateTask(task, { step: "verify" });
        return CONTINUE;
      }
    }
  }

  function delegateStep(task: Task, st: TaskState, ctl: JobControl): Step {
    if (st.delegation) {
      st = createChildren(task, st.gen, st.delegation);
      ctl.checkpoint({ subtaskIds: st.subtaskIds });
      store.recordStep(task.id, "delegate", { subtasks: st.subtaskIds });
    }
    const children = st.subtaskIds.map((id) => store.get(id)).filter((c): c is Task => c !== undefined);
    const pending = children.find((c) => !isTerminal(c));
    if (pending) {
      if (task.status !== "running") updateTask(task, { status: "running" });
      return wait(waitKey.task(pending.id));
    }
    if (children.length === 0) {
      updateTask(task, { step: "plan" });
      return CONTINUE;
    }
    const loc = agentLocale(task.ownerAgentId);
    const lines = children
      .map((c) => {
        const r = c.result;
        const agent = registry.get(c.ownerAgentId)?.slug ?? c.ownerAgentId;
        const ev = r?.evidence.map((e) => `    - ${e.claim}${e.value ? `: ${e.value}` : ""}`).join("\n") ?? "";
        const head = c.status === "cancelled" ? t(loc, "task.cancelled") : (r?.outcome ?? c.status);
        return `- [${head}] ${c.title} (${agent}): ${r?.summary ?? ""}${ev ? `\n${ev}` : ""}`;
      })
      .join("\n");
    store.recordStep(task.id, "delegate", { finished: children.map((c) => ({ id: c.id, status: c.status, outcome: c.result?.outcome })) });
    store.saveState({ ...st, subtaskIds: [], feedback: [...st.feedback, p().render("subtask-results", { results: lines })].slice(-FEEDBACK_LINES) });
    updateTask(task, { step: "plan" });
    return CONTINUE;
  }

  /**
   * Code check of the evidence. Each required item needs its own evidence entry that shares a word stem with it and
   * comes from a checkable source (tool, web, api, document, user, import); the agent's own claims do not count.
   * Meaning is judged only by the verify model when one is configured.
   */
  function evidenceIssues(loc: Locale, required: string[], evidence: Evidence[], semantic: boolean): string[] {
    const issues: string[] = [];
    if (evidence.length === 0) return required.map((item) => t(loc, "verify.missingEvidence", { item }));
    const checkable = evidence.filter((e) => e.source.kind !== "agent");
    if (semantic) {
      if (checkable.length === 0) issues.push(...required.map((item) => t(loc, "verify.unverifiedEvidence", { item })));
      return issues;
    }
    const used = new Set<number>();
    const text = (e: Evidence) => stems(`${e.claim} ${e.value ?? ""} ${e.source.title ?? ""} ${e.source.url ?? ""} ${e.source.ref ?? ""}`);
    for (const item of required) {
      const words = stems(item);
      const match = (e: Evidence, i: number) => !used.has(i) && (words.length === 0 || text(e).some((w) => words.includes(w)));
      const idx = evidence.findIndex((e, i) => e.source.kind !== "agent" && match(e, i));
      if (idx >= 0) {
        used.add(idx);
        continue;
      }
      issues.push(t(loc, evidence.some((e, i) => match(e, i)) ? "verify.unverifiedEvidence" : "verify.missingEvidence", { item }));
    }
    return issues;
  }

  /**
   * A lead may not call delegated work done while a subtask of its last delegation round came back without its result
   * (not succeeded or nothing-needed, cancelled, or without checkable evidence for its required evidence), unless the
   * lead's own report carries checkable evidence (it verified the data itself). Consult subtasks do not count.
   */
  function weakSubtaskIssues(loc: Locale, task: Task, evidence: Evidence[]): string[] {
    if (evidence.some((e) => e.source.kind !== "agent")) return [];
    const delegated = store.children(task.id).flatMap((c) => {
      const origin = store.state(c.id).origin;
      return origin?.parentTaskId === task.id ? [{ c, round: origin.round }] : [];
    });
    if (delegated.length === 0) return [];
    const last = Math.max(...delegated.map((d) => d.round));
    return delegated
      .filter((d) => d.round === last)
      .map((d) => d.c)
      .filter((c) => {
        const r = c.result;
        if (c.status === "cancelled" || !r || (r.outcome !== "succeeded" && r.outcome !== "nothing-needed")) return true;
        return c.requiredEvidence.length > 0 && !r.evidence.some((e) => e.source.kind !== "agent");
      })
      .map((c) => t(loc, "verify.weakSubtask", { title: c.title, outcome: c.status === "cancelled" ? t(loc, "task.cancelled") : (c.result?.outcome ?? c.status) }));
  }

  /**
   * What the ledger and the person recorded for a task, for verification: the changes it made and the approvals
   * decided in its runs. A change the person approved is their decision, and the ledger keeps its measurement date and
   * rollback plan, so the result need not prove those again.
   */
  function taskRecords(task: Task): { changes?: unknown[]; approvals?: unknown[] } {
    const changes = (deps.changes?.list({ agentId: task.ownerAgentId }) ?? [])
      .filter((c) => c.taskId === task.id)
      .map((c) => ({
        id: c.id,
        kind: c.kind,
        resource: c.resource,
        status: c.status,
        ...(c.necessity ? { critic: c.necessity } : {}),
        ...(c.rejectionReason ? { rejectionReason: c.rejectionReason } : {}),
        ...(c.appliedAt ? { appliedAt: c.appliedAt } : {}),
        metric: c.metric,
        ...(c.baseline !== undefined ? { baseline: c.baseline } : {}),
        ...(c.measureAt ? { measureAt: c.measureAt } : {}),
        rollbackPlan: c.rollbackPlan,
      }));
    const approvals = new Map<string, unknown>();
    for (const run of runtime.list({ taskId: task.id, limit: 20 })) {
      for (const e of events.forRun(run.id)) {
        if (e.type !== "approval.resolved" || e.taskId !== task.id) continue;
        const a: Approval = e.data;
        approvals.set(a.id, {
          title: a.title,
          decision: a.status,
          ...(a.decidedVia ? { via: a.decidedVia } : {}),
          ...(a.decidedAt ? { at: a.decidedAt } : {}),
          ...(typeof a.payload.changeProposalId === "string" ? { changeId: a.payload.changeProposalId } : {}),
        });
      }
    }
    return { ...(changes.length ? { changes } : {}), ...(approvals.size ? { approvals: [...approvals.values()] } : {}) };
  }

  async function verifyStep(task: Task, st: TaskState): Promise<Step> {
    const out = st.output;
    const loc = personLocale();
    if (!out) {
      updateTask(task, { step: "research" });
      return CONTINUE;
    }
    const issues: string[] = [];
    if (!out.summary.trim()) issues.push(t(loc, "verify.noReason"));
    if (st.unstructured) issues.push(t(loc, "verify.unstructured"));
    const needsEvidence = out.outcome === "succeeded" || out.outcome === "partially";
    if (needsEvidence && task.requiredEvidence.length > 0) issues.push(...evidenceIssues(loc, task.requiredEvidence, out.evidence, deps.models !== undefined));
    if (out.outcome === "succeeded") issues.push(...weakSubtaskIssues(loc, task, out.evidence));
    const judged = out.outcome === "succeeded" || out.outcome === "partially" || out.outcome === "nothing-needed";
    if (deps.models && judged && issues.length === 0 && (task.doneWhen.length > 0 || task.requiredEvidence.length > 0)) {
      try {
        const res = await deps.models.generate({
          role: limits.verifyRole,
          system: p().render("verify", {}),
          messages: [
            {
              role: "user",
              parts: [
                {
                  type: "text",
                  text: JSON.stringify(
                    { title: task.title, goal: task.goal, doneWhen: task.doneWhen, requiredEvidence: task.requiredEvidence, result: { outcome: out.outcome, summary: out.summary, evidence: out.evidence }, ...taskRecords(task) },
                    null,
                    2,
                  ),
                },
              ],
            },
          ],
          responseSchema: jsonSchemaOf(Verification),
          temperature: 0,
          agentId: task.ownerAgentId,
          taskId: task.id,
        });
        addTaskUsage(task.id, res.usage);
        guard(task.id, st.gen);
        task = store.get(task.id) ?? task;
        const v = Verification.safeParse(res.json ?? parseStructured(res.text, Verification));
        if (v.success && v.data.verdict === "fail") issues.push(...(v.data.missing.length ? v.data.missing : [v.data.reason || t(personLocale(), "verify.notDone")]));
      } catch (err) {
        if (err instanceof StaleJob) throw err;
        events.publish({ type: "system", data: { level: "warn", message: t(personLocale(), "system.verifyModelFailed", { error: errorText(err) }) } });
        // Without the model's judgement the full code check applies: each required item needs its own matching entry.
        if (needsEvidence && task.requiredEvidence.length > 0) issues.push(...evidenceIssues(loc, task.requiredEvidence, out.evidence, false));
      }
    }
    store.recordStep(task.id, "verify", { pass: issues.length === 0, issues }, out.runId);
    if (issues.length === 0) {
      updateTask(task, { step: "report" });
      return CONTINUE;
    }
    if (!st.reworkDone && out.outcome !== "failed") {
      store.recordStep(task.id, "rework", { issues }, out.runId);
      const next: TaskState = { ...st, reworkDone: true, feedback: [p().render("rework", { issues: issues.map((i) => `- ${i}`).join("\n"), previous: out.summary })] };
      delete next.output;
      store.saveState(next);
      updateTask(task, { step: "research" });
      return CONTINUE;
    }
    const outcome: TaskOutcome = out.outcome === "needs-decision" || out.outcome === "failed" ? out.outcome : "partially";
    store.saveState({ ...st, output: { ...out, outcome, summary: `${out.summary}\n\n${t(loc, "verify.notConfirmed", { missing: issues.join("; ") })}`.trim() } });
    updateTask(task, { step: "report" });
    return CONTINUE;
  }

  function reportStep(task: Task, st: TaskState): Step {
    const out = st.output;
    if (!out) {
      updateTask(task, { step: "research" });
      return CONTINUE;
    }
    return finish(task, st, out.outcome, out.summary, out.evidence, out.followUps);
  }

  async function advance(taskId: string, gen: number, ctl: JobControl): Promise<Step> {
    const maxSteps = limits.maxTurns * 8 + 20;
    for (let i = 0; i < maxSteps; i++) {
      guard(taskId, gen);
      let task = store.get(taskId);
      const st = store.state(taskId);
      if (!task || isTerminal(task)) return EXIT;
      if (task.status === "paused") {
        if (!st.resumeAt) return EXIT;
        if (Date.parse(st.resumeAt) > now().getTime()) return wait(waitKey.timer(st.resumeAt));
        const next: TaskState = { ...st };
        delete next.resumeAt;
        store.saveState(next);
        task = updateTask(task, { status: st.question !== undefined ? "waiting-user" : "running" });
      }
      let step: Step;
      switch (task.step) {
        case "understand":
        case "research":
        case "plan":
          step = await workStep(task, store.state(taskId), ctl);
          break;
        case "delegate":
          step = delegateStep(task, st, ctl);
          break;
        case "verify":
          step = await verifyStep(task, st);
          break;
        case "report":
          step = reportStep(task, st);
          break;
      }
      if (step.kind !== "continue") return step;
    }
    throw new Error(t(personLocale(), "task.notSettled", { steps: maxSteps }));
  }

  function waitSatisfied(task: Task, st: TaskState, key: string): boolean {
    if (key === answerKey(task.id, st.questionSeq)) return st.answer !== undefined;
    if (key.startsWith("orch:claim:")) {
      const h = store.claimHolder(key.slice("orch:claim:".length));
      const holder = h ? store.get(h.taskId) : undefined;
      return !holder || isTerminal(holder) || holder.id === task.id;
    }
    if (key.startsWith("task:")) {
      const other = store.get(key.slice("task:".length));
      return !other || isTerminal(other);
    }
    if (key.startsWith("timer:")) return Date.parse(key.slice("timer:".length)) <= now().getTime();
    return false;
  }

  const handle: JobHandler = async (job: Job, ctl) => {
    const taskId = String(job.payload.taskId ?? "");
    const gen = Number(job.payload.gen ?? 0);
    const st = store.state(taskId);
    if (st.gen !== gen) return { stale: true };
    const started: TaskState = { ...st, heartbeatAt: iso(), jobId: job.id };
    delete started.waitingOn;
    store.saveState(started);
    let key: string | undefined;
    try {
      for (let spins = 0; key === undefined; spins++) {
        const step = await advance(taskId, gen, ctl);
        if (step.kind !== "wait") return { ok: true, taskId };
        const cur = store.state(taskId);
        if (cur.gen !== gen) return { stale: true };
        const task = store.get(taskId);
        // A release or answer from before waitingOn is saved sent no signal; one after it is kept until the job parks.
        if (task && spins < 3 && waitSatisfied(task, cur, step.key)) continue;
        store.saveState({ ...cur, waitingOn: step.key });
        key = step.key;
      }
    } catch (err) {
      if (err instanceof StaleJob) return { stale: true };
      if (ctl.signal.aborted) throw err;
      const task = store.get(taskId);
      events.publish({ type: "system", data: { level: "error", message: t(personLocale(), "system.taskCrashed", { id: taskId, error: errorText(err) }) } });
      if (task && !isTerminal(task) && store.state(taskId).gen === gen) finish(task, store.state(taskId), "failed", errorText(err));
      return { error: true };
    }
    ctl.wait(key);
  };
  scheduler.registerHandler(TASK_JOB, handle);

  // ── public control ───────────────────────────────────────────────────────────────────
  const mustGet = (taskId: string): Task => {
    const task = store.get(taskId);
    if (!task) throw new ServiceError("task-not-found", 404, `unknown task ${taskId}`);
    return task;
  };

  /** Makes the task's current job stale; what it was waiting on no longer matters. */
  function bumpGen(taskId: string): TaskState {
    const next: TaskState = { ...store.state(taskId) };
    next.gen++;
    delete next.waitingOn;
    return store.saveState(next);
  }

  async function stopCurrentRun(st: TaskState) {
    if (!st.currentRunId) return;
    const run = runtime.get(st.currentRunId);
    if (run && run.endedAt !== undefined) return;
    try {
      await runtime.stop(st.currentRunId);
    } catch (err) {
      events.publish({ type: "system", data: { level: "warn", message: t(personLocale(), "system.stopRunFailed", { id: st.currentRunId ?? "", error: errorText(err) }) } });
    }
  }

  async function cancel(taskId: string): Promise<void> {
    const task = mustGet(taskId);
    if (isTerminal(task)) return;
    const prev = store.state(taskId);
    bumpGen(taskId);
    const cancelled = updateTask(task, { status: "cancelled" });
    store.recordStep(taskId, "report", { cancelled: true });
    cancelJob(prev.jobId);
    for (const child of store.children(taskId)) await cancel(child.id);
    await stopCurrentRun(prev);
    releaseClaims(taskId);
    signalEnded(cancelled);
  }

  async function pause(taskId: string): Promise<void> {
    const task = mustGet(taskId);
    if (isTerminal(task)) return;
    const prev = store.state(taskId);
    if (task.status === "paused") {
      // A system pause with a wake-up time becomes a pause only the person lifts.
      if (prev.resumeAt) {
        const next: TaskState = { ...bumpGen(taskId) };
        delete next.resumeAt;
        store.saveState(next);
        cancelJob(prev.jobId);
      }
      return;
    }
    const next: TaskState = { ...bumpGen(taskId) };
    delete next.resumeAt;
    store.saveState(next);
    updateTask(task, { status: "paused" });
    cancelJob(prev.jobId);
    for (const child of store.children(taskId)) if (!isTerminal(child)) await pause(child.id);
    await stopCurrentRun(prev);
    releaseClaims(taskId);
  }

  function deliverAnswer(task: Task, text: string): Task {
    const st = store.state(task.id);
    store.saveState({ ...st, answer: text });
    wake(task.id, answerKey(task.id, st.questionSeq));
    return store.get(task.id) ?? task;
  }

  async function resume(taskId: string): Promise<void> {
    const task = mustGet(taskId);
    if (task.status === "cancelled" || task.status === "done") return;
    const st = store.state(taskId);
    if (task.status === "failed") {
      if (task.parentTaskId) return;
      const next: TaskState = { ...st, attempts: 0, ladder: 0, reworkDone: false, delegationRounds: 0, feedback: [], seen: [], subtaskIds: [], restarts: 0 };
      delete next.output;
      delete next.delegation;
      delete next.question;
      delete next.answer;
      store.saveState(next);
      const { result: _drop, ...rest } = task;
      store.put(Task.parse({ ...rest, status: "queued", step: "research", updatedAt: iso() }));
      publishTask(store.get(taskId) ?? task);
      enqueue(taskId);
      return;
    }
    if (task.status === "waiting-user") {
      deliverAnswer(task, "");
      return;
    }
    if (task.status === "paused") {
      const next: TaskState = { ...st };
      delete next.resumeAt;
      store.saveState(next);
      // A task that was waiting for the person keeps its question.
      updateTask(task, { status: st.question !== undefined ? "waiting-user" : "queued" });
      for (const child of store.children(taskId)) if (child.status === "paused") await resume(child.id);
      enqueue(taskId);
      return;
    }
    // A turn in progress: a second job would run the same agent on the same task twice.
    const stale = now().getTime() - Date.parse(st.heartbeatAt ?? task.updatedAt) > limits.staleMs;
    if (jobAlive(st) && !(stale && jobStarted(st) && !st.waitingOn)) return;
    enqueue(taskId);
  }

  async function answer(taskId: string, text: string): Promise<Task> {
    const task = mustGet(taskId);
    if (task.status !== "waiting-user") throw new ServiceError("task-not-waiting", 409, `task ${taskId} is not waiting for an answer (status ${task.status})`);
    if (text.trim()) appendToThread(task.threadId, { role: "user", text, cards: [] });
    return deliverAnswer(task, text);
  }

  function claim(taskId: string, requested: string[]): ClaimResult {
    const resources = [...new Set(requested.map(normalizeResourceKey))];
    const task = store.get(taskId);
    if (!task || isTerminal(task)) throw new ServiceError("task-not-active", 409, `no active task ${taskId}`);
    const res = acquire(task, resources);
    if (res.ok) {
      const claims = [...new Set([...task.claims, ...resources])];
      if (claims.length !== task.claims.length) updateTask(task, { claims });
    }
    return res;
  }

  /** A job still in the scheduler's queue is not stale: re-enqueueing it would only push the task further back. */
  const jobStarted = (st: TaskState) => !st.queuedAt || (st.heartbeatAt !== undefined && st.heartbeatAt >= st.queuedAt);

  function sweep(): number {
    let woken = 0;
    const at = now().getTime();
    for (const task of store.unfinished()) {
      const st = store.state(task.id);
      if (task.status === "paused" && !st.resumeAt) continue;
      const job = st.jobId ? scheduler.getJob(st.jobId) : undefined;
      if (!job || !ALIVE.has(job.status)) {
        if (st.restarts >= limits.maxRestarts) {
          try {
            finish(task, st, "failed", t(personLocale(), "task.jobLost", { count: st.restarts }));
          } catch (err) {
            if (!(err instanceof StaleJob)) throw err;
          }
          continue;
        }
        store.saveState({ ...st, restarts: st.restarts + 1 });
        enqueue(task.id);
        woken++;
      } else if (st.waitingOn && job.status === "waiting") {
        if (waitSatisfied(task, st, st.waitingOn) && scheduler.signal(st.waitingOn) > 0) woken++;
      } else if (job.status === "running" && jobStarted(st) && at - Date.parse(st.heartbeatAt ?? task.updatedAt) > limits.staleMs) {
        enqueue(task.id);
        woken++;
      }
    }
    return woken;
  }

  function recover(): number {
    let n = 0;
    for (const task of store.unfinished()) {
      if (task.status === "paused" && !store.state(task.id).resumeAt) continue;
      enqueue(task.id);
      n++;
    }
    return n;
  }

  let watchdog: ReturnType<typeof setInterval> | undefined;

  // ── chat ─────────────────────────────────────────────────────────────────────────────
  const latestRun = (taskId: string): Run | undefined => runtime.list({ taskId, limit: 5 }).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];

  /** Delivers a chat message as the answer of a waiting task and returns the turn it starts. */
  function answerTurn(task: Task, text: string): Promise<Run> {
    return new Promise<Run>((resolve, reject) => {
      let settled = false;
      const settle = (run?: Run) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        clearTimeout(timer);
        const r = run ?? latestRun(task.id);
        if (r) resolve(r);
        else reject(new ServiceError("no-run", 409, `task ${task.id} took the answer but started no turn`));
      };
      const unsubscribe = events.subscribe(
        (e) => {
          if (e.type === "run.started") settle(e.data);
          else if (e.type === "task.updated" && ANSWER_STOPS.has(e.data.status)) settle();
        },
        (e) => (e.type === "run.started" && e.data.taskId === task.id) || (e.type === "task.updated" && e.data.id === task.id),
      );
      const timer = setTimeout(() => settle(), limits.answerTurnWaitMs);
      timer.unref?.();
      try {
        deliverAnswer(task, text);
      } catch (err) {
        settled = true;
        unsubscribe();
        clearTimeout(timer);
        reject(err);
      }
    });
  }

  function replyInThread(threadId: string, agent: AgentDefinition, run: Run): void {
    const text = run.output?.trim() || run.report?.question?.text || "";
    if (text) {
      appendToThread(threadId, { role: "agent", agentId: agent.id, runId: run.id, text, cards: [] });
      return;
    }
    if (run.status === "failed" || run.status === "stopped" || run.status === "paused") {
      const loc = personLocale();
      appendToThread(threadId, { role: "system", agentId: agent.id, runId: run.id, text: t(loc, `chat.${run.status}`, { error: run.error ?? (run.report?.reason ? t(loc, `runReason.${run.report.reason}`) : "") }), cards: [] });
    }
  }

  async function chat(input: { text: string; agentId?: string; threadId?: string; channel?: ChannelKind; attachments?: { name: string; mime?: string; path: string }[] }): Promise<{ run: Run; threadId: string }> {
    const thread = input.threadId ? threads.get(input.threadId) : undefined;
    if (input.threadId && !thread) throw new ServiceError("thread-not-found", 404, `unknown thread ${input.threadId}`);
    const agent = input.agentId ? registry.get(input.agentId) : thread ? registry.get(thread.agentId) : registry.chiefOfStaff();
    if (!agent) throw new ServiceError(input.agentId ? "agent-not-found" : "no-chief-of-staff", 404, t(personLocale(), "task.noAgent"));
    if (!agent.enabled) throw new ServiceError("agent-disabled", 409, t(personLocale(), "task.noAgent"));
    const files = input.attachments ?? [];
    const fileCards = files.length ? [{ type: "attachments", data: { files } }] : [];
    const fileList = files.map((f) => `- ${f.name}${f.mime ? ` (${f.mime})` : ""}: ${f.path}`).join("\n");

    const waiting = thread ? store.waitingInThread(thread.id) : undefined;
    if (thread && waiting) {
      threads.append({ threadId: thread.id, role: "user", text: input.text, cards: fileCards });
      const run = await answerTurn(waiting, files.length ? `${input.text}\n\n${p().render("attachments", { files: fileList })}` : input.text);
      return { run, threadId: thread.id };
    }

    const threadId = thread?.id ?? threads.create(agent.id, firstLine(input.text, 60) || t(personLocale(), "task.untitled"), input.channel ?? "app").id;
    const history = limits.chatHistory > 0 ? threads.messages(threadId, limits.chatHistory) : [];
    threads.append({ threadId, role: "user", text: input.text, cards: fileCards });
    const roster = contactable(agent).map((a) => `- ${a.slug} (${a.name}): ${a.role}`).join("\n") || "-";
    const context = [p().render("chat", { roster, language: agent.language, chief: agent.isChiefOfStaff ? "yes" : "no", taskTools: hasTool(agent, "task_create") ? "yes" : "no" })];
    if (files.length) context.push(p().render("attachments", { files: fileList }));
    if (history.length) context.push(p().render("chat-history", { history: history.map((m) => `${m.role}: ${m.text}`).join("\n") }));
    const { run, done } = runtime.start({ agent, input: input.text, threadId, context });
    const replied = done
      .then(
        (final) => replyInThread(threadId, agent, final),
        (err) => {
          events.publish({ type: "system", data: { level: "warn", message: t(personLocale(), "system.chatRunFailed", { id: run.id, error: errorText(err) }) } });
          replyInThread(threadId, agent, { ...run, status: "failed", error: errorText(err) });
        },
      )
      .catch((err: unknown) => {
        events.publish({ type: "system", data: { level: "warn", message: t(personLocale(), "system.chatReplyFailed", { id: run.id, error: errorText(err) }) } });
      });
    chatReplies.set(run.id, replied);
    void replied.then(() => chatReplies.delete(run.id));
    return { run, threadId };
  }

  const steps = (taskId: string): TaskStepRecord[] => store.steps(taskId);

  return {
    submit,
    tools: () =>
      createAgentTools({
        registry,
        runtime,
        goals,
        store,
        prompts: p,
        now,
        submit: (a, from, opts) => submit(a, from, opts),
        claim,
        mayHandWork,
        isAncestor,
      }),
    getTask: (id) => store.get(id),
    listTasks,
    cancel,
    pause,
    resume,
    answer,
    chat,
    goals,
    claim,
    subtasks: (id) => store.children(id),
    steps,
    state: (id) => store.state(id),
    recover,
    sweep,
    start(opts = {}) {
      const recovered = recover();
      const every = opts.watchdogMs ?? 60_000;
      if (every > 0 && !watchdog) {
        watchdog = setInterval(() => sweep(), every);
        watchdog.unref?.();
      }
      return { recovered };
    },
    stop() {
      if (watchdog) clearInterval(watchdog);
      watchdog = undefined;
    },
  };
}

export type { StepName };
