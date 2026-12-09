import {
  actor,
  isPersonActor,
  RunReport,
  ServiceError,
  type AgentDefinition,
  type ChatMessage,
  type Clock,
  type EventOf,
  type ExternalAgentDriver,
  type NewEvent,
  type Run,
  type RunStatus,
  type Task,
  type TeamBotEventType,
} from "@teambot/contracts";
import { LoopGuard } from "./loop-guard.ts";
import type { RunStore } from "./run-store.ts";
import type { EngineDeps, EngineLimits } from "./types.ts";
import { t } from "./i18n.ts";
import { errorMessage } from "./util.ts";

export type EngineReason = NonNullable<RunReport["reason"]>;

/** Author of the engine's own notes to the agent (ChatMessage.author), such as the reminder to report. */
export const ENGINE_NOTE = actor.system("engine");

/** Who wrote a run's input (ChatMessage.author): the person in a chat; in a task whoever created the task. */
export function inputAuthor(task: Task | undefined): string {
  if (!task) return actor.user;
  const by = task.createdBy;
  if (isPersonActor(by)) return by;
  return by.startsWith("agt_") ? actor.agent(by) : actor.system(by);
}

/** A report the engine writes itself (escalations, pauses, interruptions). */
export function engineReport(outcome: RunReport["outcome"], summary: string, extra: { reason?: EngineReason; retryAt?: string } = {}): RunReport {
  return RunReport.parse({ outcome, summary, by: "engine", ...extra });
}

/** In-memory state of one executing run. `run` is what is persisted and published. */
export class ActiveRun {
  readonly run: Run;
  readonly agent: AgentDefinition;
  readonly task: Task | undefined;
  readonly threadId: string | undefined;
  readonly input: string;
  readonly controller = new AbortController();
  readonly guard: LoopGuard;
  readonly steers: string[] = [];
  readonly transcript: ChatMessage[] = [];
  /** Earlier messages (thread history or the run this one continues) sent before the transcript; not part of it. */
  history: ChatMessage[] = [];
  /** Set by a tool (task_report, ask_user), the loop guard or a limit: finish after the current step. */
  end: { status: RunStatus; error?: string } | undefined;
  modelCalls = 0;
  toolCalls = 0;
  /** task_report refused once for too few evidence items; the next report is accepted (the orchestrator verifies). */
  evidenceRefused = false;
  /** The messages sent to the model had to be compacted at least once (reported once per run). */
  compacted = false;
  /** Approvals this run is blocked on right now (its own waits and gate approvals announced with its runId). */
  readonly approvalWaits = new Set<string>();
  external: { driver: ExternalAgentDriver; sessionId?: string } | undefined;
  /** A CLI's own tool calls the policy or the person refused, matched to their tool results (consumed there). */
  readonly refusals: { toolId: string; by: "policy" | "person" }[] = [];

  constructor(run: Run, agent: AgentDefinition, task: Task | undefined, threadId: string | undefined, input: string, limits: EngineLimits) {
    this.run = run;
    this.agent = agent;
    this.task = task;
    this.threadId = threadId;
    this.input = input;
    this.guard = new LoopGuard(limits.loopRepeatLimit, limits.loopSameInputLimit);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Ends the run after the current step, with an optional report. */
  finish(status: RunStatus, opts: { report?: RunReport; error?: string } = {}): void {
    this.end = { status, ...(opts.error ? { error: opts.error } : {}) };
    if (opts.report) this.run.report = opts.report;
  }

  /** Text of the last assistant message that has any (the run's answer). */
  lastAssistantText(): string | undefined {
    for (let i = this.transcript.length - 1; i >= 0; i--) {
      const m = this.transcript[i];
      if (m?.role !== "assistant") continue;
      const text = m.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
      if (text) return text;
    }
    return undefined;
  }
}

/** Shared engine internals handed to the loop, tools and drivers. */
export class EngineCtx {
  readonly deps: EngineDeps;
  readonly limits: EngineLimits;
  readonly store: RunStore;
  readonly clock: Clock;
  readonly active = new Map<string, ActiveRun>();

  constructor(deps: EngineDeps, limits: EngineLimits, store: RunStore, clock: Clock) {
    this.deps = deps;
    this.limits = limits;
    this.store = store;
    this.clock = clock;
  }

  nowIso(): string {
    return this.clock().toISOString();
  }

  /** A text for the person in Settings.locale (CONTRACT-DECISIONS section 16), read when it is written. */
  text(key: string, vars: Record<string, string | number> = {}): string {
    return t(this.deps.locale?.() ?? "nl", key, vars);
  }

  /** Publishes a run event. A rejected event (invalid payload) is reported, never allowed to break the run. */
  emit<T extends TeamBotEventType>(st: ActiveRun, type: T, data: EventOf<T>["data"]): void {
    publishScoped(this.deps, { agentId: st.agent.id, runId: st.run.id, ...(st.task ? { taskId: st.task.id } : {}) }, type, data);
  }

  /** A "system" event about a run; never throws. */
  system(st: ActiveRun, level: "info" | "warn" | "error", message: string): void {
    this.emit(st, "system", { level, message });
  }

  /** Saves the run record and the transcript. */
  persist(st: ActiveRun): void {
    this.store.putRun(st.run);
    this.store.saveTranscript(st.run, st.transcript);
  }

  /** Saves the run record (usage, model, status) and publishes run.updated. */
  update(st: ActiveRun): void {
    this.store.putRun(st.run);
    this.emit(st, "run.updated", structuredClone(st.run));
  }

  /** Run.skillsLoaded comes from the skill service's own record of loads in this run (the trace). */
  syncSkills(st: ActiveRun): void {
    const skills = this.deps.skills;
    if (!skills) return;
    try {
      st.run.skillsLoaded = skills.loadsForRun(st.run.id).map((l) => ({ skillId: l.skillId, version: l.version, at: l.at }));
    } catch (err) {
      this.system(st, "warn", this.text("warn.skillsUnreadable", { error: errorMessage(err) }));
    }
  }

  /** The active run a tool call belongs to; the caller's agent must own it (no acting on another agent's run). */
  activeRun(runId: string, agentId: string): ActiveRun {
    const st = this.active.get(runId);
    if (!st) throw new ServiceError("run-not-active", 409, `Run ${runId} is not active in this engine`);
    if (st.agent.id !== agentId) throw new ServiceError("run-not-owned", 403, `Run ${runId} belongs to another agent`);
    return st;
  }

  /** Marks the run as blocked on (or released from) an approval; status and run.updated follow the set of waits. */
  approvalWait(st: ActiveRun, approvalId: string, waiting: boolean): void {
    if (waiting) st.approvalWaits.add(approvalId);
    else st.approvalWaits.delete(approvalId);
    if (st.run.endedAt) return;
    if (st.approvalWaits.size > 0 && st.run.status === "running") {
      st.run.status = "waiting-approval";
      this.update(st);
    } else if (st.approvalWaits.size === 0 && st.run.status === "waiting-approval") {
      st.run.status = "running";
      this.update(st);
    }
  }

  /** Runs `wait` while the run counts as waiting for this approval. */
  async waitingFor<T>(st: ActiveRun, approvalId: string, wait: () => Promise<T>): Promise<T> {
    this.approvalWait(st, approvalId, true);
    try {
      return await wait();
    } finally {
      this.approvalWait(st, approvalId, false);
    }
  }
}

/** bus.publish that reports a rejected event as a system event and never throws. */
export function publishScoped<T extends TeamBotEventType>(
  deps: Pick<EngineDeps, "bus" | "locale">,
  scope: { agentId?: string; runId?: string; taskId?: string },
  type: T,
  data: EventOf<T>["data"],
): void {
  try {
    deps.bus.publish({ type, data, ...scope } as unknown as NewEvent<T>);
  } catch (err) {
    try {
      deps.bus.publish({ type: "system", ...scope, data: { level: "error", message: t(deps.locale?.() ?? "nl", "warn.eventRejected", { type, error: errorMessage(err) }) } });
    } catch {
      // The bus itself is failing; the run record still captures the outcome.
    }
  }
}
