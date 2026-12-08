import type {
  AgentDefinition,
  ChatMessage,
  EventOf,
  ExternalAgentDriver,
  NewEvent,
  Run,
  Task,
  TeamBotEventType,
} from "@teambot/contracts";
import { nowIso } from "@teambot/contracts";
import { LoopGuard } from "./loop-guard.ts";
import { errorMessage } from "./util.ts";
import type { RunStore } from "./run-store.ts";
import type { EngineDeps, EngineLimits, TaskReport } from "./types.ts";

/** In-memory state of one executing run. */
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
  /** Earlier thread messages sent to the model before the transcript; not part of this run's transcript. */
  history: ChatMessage[] = [];
  report: TaskReport | undefined;
  /** Set by a tool (task_report, ask_user) or the loop guard: finish after the current step. */
  end: { status: Run["status"]; error?: string } | undefined;
  modelCalls = 0;
  toolCalls = 0;
  external: { driver: ExternalAgentDriver; sessionId?: string } | undefined;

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

  recordSkillLoad(skillId: string, version: string): boolean {
    if (this.run.skillsLoaded.some((s) => s.skillId === skillId && s.version === version)) return false;
    this.run.skillsLoaded.push({ skillId, version, at: nowIso() });
    return true;
  }

  loadedSkill(skillId: string): { skillId: string; version: string } | undefined {
    return [...this.run.skillsLoaded].reverse().find((s) => s.skillId === skillId);
  }
}

/** Shared engine internals handed to the loop, tools and drivers. */
export class EngineCtx {
  readonly deps: EngineDeps;
  readonly limits: EngineLimits;
  readonly store: RunStore;
  readonly active = new Map<string, ActiveRun>();
  /** McpHub.serveTeamBotTools result, started once and shared by all external runs. */
  served: Promise<{ stdioCommand: string[]; httpUrl: string }> | undefined;

  constructor(deps: EngineDeps, limits: EngineLimits, store: RunStore) {
    this.deps = deps;
    this.limits = limits;
    this.store = store;
  }

  /** Publishes a run event. A rejected event (invalid payload) is reported, never allowed to break the run. */
  emit<T extends TeamBotEventType>(st: ActiveRun, type: T, data: EventOf<T>["data"]): void {
    const scope = { agentId: st.agent.id, runId: st.run.id, ...(st.task ? { taskId: st.task.id } : {}) };
    try {
      this.deps.bus.publish({ type, data, ...scope } as unknown as NewEvent<T>);
    } catch (err) {
      try {
        this.deps.bus.publish({ type: "system", ...scope, data: { level: "error", message: `event ${type} rejected: ${errorMessage(err)}` } });
      } catch {
        // The bus itself is failing; the run record still captures the outcome.
      }
    }
  }

  /** A "system" event about a run; never throws (a failing bus must not break a run or leave a rejected promise). */
  system(st: ActiveRun, level: "info" | "warn" | "error", message: string): void {
    this.emit(st, "system", { level, message });
  }

  persist(st: ActiveRun): void {
    this.store.putRun(st.run);
    this.store.saveState(st.run, st.report, st.transcript);
  }

  /** The active run a tool call belongs to; the caller's agent must own it (no acting on another agent's run). */
  activeRun(runId: string, agentId: string): ActiveRun {
    const st = this.active.get(runId);
    if (!st) throw new Error(`Run ${runId} is not active in this engine`);
    if (st.agent.id !== agentId) throw new Error(`Run ${runId} belongs to another agent`);
    return st;
  }
}
