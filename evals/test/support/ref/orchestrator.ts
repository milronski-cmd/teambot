import {
  newId,
  Task,
  TaskOutcome,
  type AgentDefinition,
  type AgentRegistry,
  type AgentStatus,
  type Assignment,
  type EventBus,
  type Goal,
  type GoalService,
  type KpiReading,
  type Orchestrator,
  type Run,
  type RunReport,
  type TaskStepRecord,
  type Team,
} from "@teambot/contracts";
import { iso, isData, type RefCtx } from "./common.ts";
import type { RefEngine } from "./engine.ts";

export class RefAgents implements AgentRegistry {
  private map = new Map<string, AgentDefinition>();
  list() {
    return [...this.map.values()];
  }
  get(idOrSlug: string) {
    return this.map.get(idOrSlug) ?? this.list().find((a) => a.slug === idOrSlug);
  }
  upsert(a: AgentDefinition) {
    this.map.set(a.id, a);
    return a;
  }
  remove(id: string) {
    this.map.delete(id);
  }
  chiefOfStaff() {
    return this.list().find((a) => a.isChiefOfStaff);
  }
  teams(): Team[] {
    return [];
  }
  upsertTeam(t: Team) {
    return t;
  }
  status(id: string): AgentStatus {
    return { agentId: id, state: "idle", spentTodayUsd: 0 };
  }
  templates() {
    return [];
  }
  installTemplate(slug: string): AgentDefinition {
    throw new Error(`no template ${slug} in the reference registry`);
  }
  async draftAgent(): Promise<AgentDefinition> {
    throw new Error("the reference registry does not draft agents");
  }
}

class RefGoals implements GoalService {
  private goals = new Map<string, Goal>();
  private kpi: KpiReading[] = [];
  list() {
    return [...this.goals.values()];
  }
  get(id: string) {
    return this.goals.get(id);
  }
  upsert(g: Goal) {
    this.goals.set(g.id, g);
    return g;
  }
  remove(id: string) {
    this.goals.delete(id);
  }
  recordReading(r: KpiReading) {
    this.kpi.push(r);
  }
  readings(goalId: string, kpiId?: string) {
    return this.kpi.filter((r) => r.goalId === goalId && (!kpiId || r.kpiId === kpiId));
  }
}

const STATUS_OF: Partial<Record<RunReport["outcome"], Task["status"]>> = { "ask-user": "waiting-user", stuck: "failed", paused: "paused" };

/** Chief-of-staff flow: run the owner; on "delegate" create the subtasks, run them, verify, and run the owner again to combine. */
export class RefOrchestrator implements Orchestrator {
  goals = new RefGoals();
  private tasks = new Map<string, Task>();
  private stepLog: TaskStepRecord[] = [];
  private bus: EventBus;
  private agents: RefAgents;
  private engine: () => RefEngine;
  private ctx: RefCtx;

  constructor(deps: { bus: EventBus; agents: RefAgents; engine: () => RefEngine }, ctx: RefCtx) {
    this.bus = deps.bus;
    this.agents = deps.agents;
    this.engine = deps.engine;
    this.ctx = ctx;
  }

  getTask(id: string) {
    return this.tasks.get(id);
  }

  listTasks(filter?: { agentId?: string; status?: Task["status"][]; goalId?: string }) {
    return [...this.tasks.values()].filter(
      (t) => (!filter?.agentId || t.ownerAgentId === filter.agentId) && (!filter?.status || filter.status.includes(t.status)) && (!filter?.goalId || t.goalId === filter.goalId),
    );
  }

  steps(taskId: string): TaskStepRecord[] {
    return this.stepLog.filter((s) => s.taskId === taskId);
  }

  private save(t: Task, created = false): Task {
    const v = Task.parse({ ...t, updatedAt: iso(this.ctx) });
    this.tasks.set(v.id, v);
    this.bus.publish({ type: created ? "task.created" : "task.updated", taskId: v.id, agentId: v.ownerAgentId, data: v });
    return v;
  }

  private patch(id: string, p: Partial<Task>): Task {
    const next = this.save({ ...this.tasks.get(id)!, ...p });
    if (p.step) this.stepLog.push({ taskId: id, step: p.step, output: null, at: iso(this.ctx) });
    return next;
  }

  /** Why a "succeeded" report cannot stand while subtasks came back weak (verify step); undefined when it can. */
  verify(taskId: string): string | undefined {
    const weak = this.listTasks().filter(
      (s) => s.parentTaskId === taskId && (s.result?.outcome !== "succeeded" || (s.requiredEvidence.length > 0 && !(s.result?.evidence ?? []).some(isData))),
    );
    return weak.length ? `subtasks without the required result: ${weak.map((s) => `"${s.title}" (${s.result?.outcome ?? s.status})`).join(", ")}` : undefined;
  }

  waiting(taskId: string, waiting: boolean) {
    const t = this.tasks.get(taskId);
    if (t && (t.status === "running" || t.status === "waiting-approval")) this.patch(taskId, { status: waiting ? "waiting-approval" : "running" });
  }

  async submit(a: Assignment, from: "user" | string): Promise<Task> {
    const owner = a.toAgentId ? this.agents.get(a.toAgentId) : this.agents.chiefOfStaff();
    if (!owner) throw new Error("no agent to take the assignment");
    const at = iso(this.ctx);
    const task = this.save(
      Task.parse({
        id: newId("tsk"),
        title: a.text.split("\n")[0]!.slice(0, 80),
        goal: a.text,
        type: a.type ?? "general",
        doneWhen: a.doneWhen ?? [],
        ownerAgentId: owner.id,
        createdBy: from,
        ...(a.parentTaskId ? { parentTaskId: a.parentTaskId } : {}),
        ...(a.goalId ? { goalId: a.goalId } : {}),
        ...(a.priority ? { priority: a.priority } : {}),
        createdAt: at,
        updatedAt: at,
      }),
      true,
    );
    this.start(task.id);
    return task;
  }

  private start(taskId: string, context: string[] = []) {
    void this.work(taskId, context).catch((err) => this.patch(taskId, { status: "failed", result: { outcome: "failed", summary: String(err), evidence: [], followUps: [] } }));
  }

  async cancel(id: string) {
    this.patch(id, { status: "cancelled" });
  }
  async pause(id: string) {
    this.patch(id, { status: "paused" });
  }
  async resume(id: string) {
    this.patch(id, { status: "running" });
  }

  async answer(taskId: string, text: string): Promise<Task> {
    const t = this.tasks.get(taskId);
    if (!t || t.status !== "waiting-user") throw new Error(`task ${taskId} does not wait for an answer`);
    this.start(taskId, [`The person answered: ${text}`]);
    return t;
  }

  async chat(input: { text: string; agentId?: string; threadId?: string }) {
    const agent = input.agentId ? this.agents.get(input.agentId) : this.agents.chiefOfStaff();
    if (!agent) throw new Error("no agent to chat with");
    const { run } = this.engine().start(agent, input.text);
    return { run, threadId: input.threadId ?? newId("thr") };
  }

  private async work(taskId: string, context: string[]): Promise<Task> {
    let task = this.patch(taskId, { status: "running", step: "understand" });
    const agent = this.agents.get(task.ownerAgentId)!;
    const input = `${task.title}\n\n${task.goal}`;
    for (let round = 0; round < 2; round++) {
      const run: Run = await this.engine().start(agent, input, task, [...context]).done;
      const report = run.report;
      if (report?.outcome === "delegate" && round === 0) {
        task = this.patch(taskId, { step: "delegate" });
        for (const spec of report.subtasks) {
          const owner = this.agents.get(spec.agent);
          if (!owner || owner.id === agent.id) continue;
          const at = iso(this.ctx);
          const sub = this.save(
            Task.parse({
              id: newId("tsk"),
              title: spec.title,
              goal: spec.goal,
              context: spec.context,
              type: spec.type ?? "general",
              doneWhen: spec.doneWhen,
              requiredEvidence: spec.requiredEvidence,
              claims: spec.claims,
              ownerAgentId: owner.id,
              createdBy: agent.id,
              parentTaskId: taskId,
              createdAt: at,
              updatedAt: at,
            }),
            true,
          );
          await this.work(sub.id, []);
        }
        task = this.patch(taskId, { step: "verify" });
        context = this.listTasks()
          .filter((s) => s.parentTaskId === taskId)
          .map((s) => `Subtask "${s.title}" (${s.status}): ${s.result?.outcome ?? "no result"} - ${s.result?.summary ?? ""} [${s.result?.evidence.length ?? 0} evidence]`);
        continue;
      }
      const outcome = TaskOutcome.safeParse(report?.outcome);
      return this.patch(taskId, {
        step: "report",
        status: outcome.success ? "done" : report ? (STATUS_OF[report.outcome] ?? "failed") : "failed",
        ...(outcome.success
          ? { result: { outcome: outcome.data, summary: report!.summary, evidence: report!.evidence, followUps: report!.followUps } }
          : !report || report.outcome === "delegate"
            ? { result: { outcome: "failed", summary: report ? "delegated twice" : (run.error ?? "the run ended without a report"), evidence: [], followUps: [] } }
            : {}),
      });
    }
    return this.tasks.get(taskId)!;
  }
}
